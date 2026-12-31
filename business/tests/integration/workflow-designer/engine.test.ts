// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdir, mkdtemp, rm, symlink } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { caseTest } from '../../../../engineering/testing/flow-test.js'
import { officialEnginePaths, probeEngine, resolveEngine, EngineResolveError, type EngineLocation } from '../../../domain/workflow-designer/src/client/engine.js'
import { execute, terminate, type ExecuteOptions, type ExecuteResult } from '../../../domain/workflow-designer/src/client/process.js'
import {
  ENGINE_COMMAND_TERMINATION_GRACE_MS, ENGINE_COMMAND_TIMEOUT_MS, HOST_PLUGIN_EXECUTION_DEADLINE_MS,
  MAX_ENGINE_COMMANDS_PER_CALL, PROBE_TIMEOUT_MS,
} from '../../../domain/workflow-designer/src/client/limits.js'

const FAKE_ENGINE = join(import.meta.dirname, '../../support/workflow-designer/fake-engine.mjs')

async function capture(work: () => Promise<unknown>): Promise<Error> {
  try {
    await work()
  } catch (error) {
    return error as Error
  }
  throw new Error('expected the call to reject')
}

const reply = (code: number | null, stdout = '', stderr = '', timedOut = false): ExecuteResult => ({ code, stdout, stderr, truncated: false, timedOut })
const usable = async () => ({ file: true })
const answer = (selection: unknown) => async () => ({ engine: selection })

caseTest('resolveEngine prefers ICODE_CHRYS_BINARY over every other source', { category: 'unit', reason: 'An explicit override must win over the engine-management channel and the official path, otherwise CI or an operator asking for one specific binary could silently run another one.' }, async () => {
  const engine = await resolveEngine({
    env: { ICODE_CHRYS_BINARY: '/opt/engines/chrys', ICODE_PROFILE: 'test', ICODE_INSTALL_ROOT: '/opt/root' },
    platform: 'darwin',
    home: '/home/tester',
    inspect: usable,
    locate: async () => { throw new Error('the override must win before the channel is consulted') },
  })
  assert.deepEqual(engine, { path: resolve('/opt/engines/chrys'), source: 'override', environment: {}, notes: [] })
})

caseTest('resolveEngine takes the instance the engine-management plugin selected, with its environment and self-reported roots', { category: 'unit', reason: 'In a test-profile client the isolated root holds state and the pyapp runtime but no launcher, so guessing a path there can never find the instance the user adopted; the engine-management plugin is the only owner of that fact, and its entry, environment, config directory, session root and python interpreter must be adopted verbatim.' }, async () => {
  const engine = await resolveEngine({
    env: {},
    platform: 'darwin',
    home: '/home/tester',
    inspect: usable,
    locate: answer({
      state: 'ready',
      entry: '/Users/tester/.local/bin/icode',
      version: '0.28.0',
      environment: { PYAPP_INSTALL_DIR_CHRYS: '/srv/install/chrys/runtime', HOME: '/srv/install/chrys/home' },
      config: '/srv/install/chrys/home/.chrys',
      sessionRoot: '/srv/install/chrys/home/.chrys/sessions-root',
      python: '/srv/install/chrys/runtime/python/bin/chrys-runtime',
    }),
  })
  assert.deepEqual(engine, {
    path: resolve('/Users/tester/.local/bin/icode'),
    source: 'selected',
    environment: { PYAPP_INSTALL_DIR_CHRYS: '/srv/install/chrys/runtime', HOME: '/srv/install/chrys/home' },
    configDir: '/srv/install/chrys/home/.chrys',
    sessionRootDir: '/srv/install/chrys/home/.chrys/sessions-root',
    python: '/srv/install/chrys/runtime/python/bin/chrys-runtime',
    notes: [],
  })

  const relativePython = await capture(() => resolveEngine({
    env: {},
    platform: 'darwin',
    home: '/home/tester',
    inspect: usable,
    locate: answer({ state: 'ready', entry: '/Users/tester/.local/bin/icode', python: 'relative/python' }),
  }))
  assert.match(relativePython.message, /python 路径不合法/)
})

caseTest('resolveEngine falls back to the official launcher when the engine channel answers none or fails, and records why', { category: 'unit', reason: 'The channel can legitimately be unavailable (plugin disabled, version mismatch, rejected call) or report that no instance is installed; the documented official-path rule must still work then, but the reason the channel did not answer has to stay visible instead of being silently substituted away.' }, async () => {
  const official = join('/home/tester', '.local', 'bin', 'icode')

  const none = await resolveEngine({ env: {}, platform: 'darwin', home: '/home/tester', inspect: usable, locate: answer({ state: 'none', reason: 'No iCode installation is available on this device' }) })
  assert.equal(none.path, official)
  assert.equal(none.source, 'official')
  assert.equal(none.notes.length, 1)
  assert.match(none.notes[0]!, /No iCode installation is available/)

  const failed = await resolveEngine({ env: {}, platform: 'darwin', home: '/home/tester', inspect: usable, locate: async () => { throw new Error('FORBIDDEN_DEPENDENCY') } })
  assert.equal(failed.source, 'official')
  assert.match(failed.notes[0]!, /FORBIDDEN_DEPENDENCY/)
})

caseTest('resolveEngine fails loudly on a malformed channel payload or an unusable selected entry', { category: 'unit', reason: 'A wrong payload shape across the plugin boundary means the protocol broke; treating it as "no engine" would hide the defect behind an official-path fallback. A selected entry that cannot be inspected is the same class of inconsistency.' }, async () => {
  const malformed = await capture(() => resolveEngine({ env: {}, platform: 'darwin', home: '/home/tester', inspect: usable, locate: answer({ state: 'ready' }) }))
  assert.match(malformed.message, /不是绝对路径/)

  const envelopeless = await capture(() => resolveEngine({ env: {}, platform: 'darwin', home: '/home/tester', inspect: usable, locate: async () => ({}) }))
  assert.match(envelopeless.message, /缺少 engine 字段/)

  const wrongType = await capture(() => resolveEngine({ env: {}, platform: 'darwin', home: '/home/tester', inspect: usable, locate: answer({ state: 'ready', entry: '/opt/engines/chrys', environment: { HOME: 7 } }) }))
  assert.match(wrongType.message, /运行环境项不合法/)

  const unreadable = await capture(() => resolveEngine({ env: {}, platform: 'darwin', home: '/home/tester', inspect: async () => undefined, locate: answer({ state: 'ready', entry: '/opt/engines/chrys' }) }))
  assert.ok(unreadable.message.includes(resolve('/opt/engines/chrys')), 'the error must name the selected path')
  assert.match(unreadable.message, /selected/)
})

caseTest('resolveEngine treats a selected instance the engine channel reports as failed as a loud failure, never a fallback', { category: 'unit', reason: 'A selected instance that is present but cannot be inspected is an explicit failure: silently substituting the official launcher would run a different engine than the one the user adopted. The consumer must reject with the selected-unusable reason and never return an official source.' }, async () => {
  const failure = await capture(() => resolveEngine({ env: {}, platform: 'darwin', home: '/home/tester', inspect: usable, locate: answer({ state: 'failed', reason: 'Selected iCode could not be inspected: iCode inspection exited 1' }) }))
  assert.ok(failure instanceof EngineResolveError, 'a failed selection must reject with the explicit resolve error')
  assert.equal((failure as EngineResolveError).reason, 'selected-unusable')
  assert.match(failure.message, /本机选中的 iCode 不可用/)
  assert.match(failure.message, /Selected iCode could not be inspected/, 'the channel reason must reach the user')

  const silent = await capture(() => resolveEngine({ env: {}, platform: 'darwin', home: '/home/tester', inspect: usable, locate: answer({ state: 'failed' }) }))
  assert.match(silent.message, /却没有给出原因/)
})

caseTest('resolveEngine still falls through to the official launcher when the engine channel reports none', { category: 'unit', reason: 'The state:none contract is unchanged: the channel answered that no instance is installed, so the documented official-path fallback must still resolve while the reason stays visible in notes.' }, async () => {
  const engine = await resolveEngine({ env: {}, platform: 'darwin', home: '/home/tester', inspect: usable, locate: answer({ state: 'none', reason: 'No iCode installation is available on this device' }) })
  assert.equal(engine.source, 'official', 'none keeps the documented official fallback')
  assert.match(engine.notes.join('\n'), /No iCode installation is available/)
})

caseTest('resolveEngine resolves the official icode launcher per platform and ignores legacy chrys launchers', { category: 'unit', reason: 'macOS/Linux and Windows install the official icode launcher at platform-specific conventional paths and no longer auto-discover retired chrys launchers.' }, async () => {
  const home = '/home/tester'
  const official = (name: string) => join(home, '.local', 'bin', name)
  for (const platform of ['darwin', 'linux'] as const) {
    assert.equal((await resolveEngine({ env: {}, platform, home, inspect: usable })).path, official('icode'))
    const onlyLegacy = await capture(() => resolveEngine({ env: {}, platform, home, inspect: async path => (path === official('chrys') ? { file: true } : undefined) }))
    assert.match(onlyLegacy.message, /未找到可用的 iCode 引擎/)
  }
  const windows = join(home, 'AppData', 'Local', 'chrys', 'bin', 'icode.exe')
  assert.equal((await resolveEngine({ env: {}, platform: 'win32', home, inspect: usable })).path, windows)
  assert.equal((await resolveEngine({ env: { LOCALAPPDATA: join(home, 'AppData', 'Local') }, platform: 'win32', home: '/elsewhere', inspect: usable })).path, windows)
})

caseTest('resolveEngine names every path it tried instead of falling back when no launcher exists', { category: 'unit', reason: 'A missing launcher must be an explicit error naming the candidate and the override, not a silent fallback that hides a broken installation.' }, async () => {
  const missing = await capture(() => resolveEngine({ env: {}, platform: 'darwin', home: '/home/tester', inspect: async () => undefined }))
  assert.ok(missing.message.includes(join('/home/tester', '.local', 'bin', 'icode')), 'the error must name the official path')
  assert.equal(missing.message.includes(join('/home/tester', '.local', 'bin', 'chrys')), false, 'retired chrys path is no longer probed')
  assert.match(missing.message, /ICODE_CHRYS_BINARY/)

  const overridden = await capture(() => resolveEngine({ env: { ICODE_CHRYS_BINARY: '/opt/missing/chrys' }, platform: 'darwin', inspect: async () => undefined }))
  assert.ok(overridden.message.includes(resolve('/opt/missing/chrys')), 'the override error must name the override path')
  assert.match(overridden.message, /override/)

  const notAFile = await capture(() => resolveEngine({ env: {}, platform: 'darwin', home: '/home/tester', inspect: async () => ({ file: false }) }))
  assert.match(notAFile.message, /不是文件/)
})

caseTest('resolveEngine rejects an engine owned by another system user', { category: 'unit', reason: 'Running another user\u2019s binary crosses a privilege boundary; the discovery contract treats that as an explicit failure.', skip: typeof process.getuid !== 'function' }, async () => {
  const uid = process.getuid?.()
  assert.ok(typeof uid === 'number')
  const foreign = await capture(() => resolveEngine({ env: {}, platform: 'darwin', home: '/home/tester', inspect: async () => ({ file: true, uid: uid + 1 }) }))
  assert.match(foreign.message, /另一个系统用户/)
  const owned = await resolveEngine({ env: {}, platform: 'darwin', home: '/home/tester', inspect: async () => ({ file: true, uid }) })
  assert.equal(owned.source, 'official')
})

caseTest('probeEngine distinguishes a supported engine, an unsupported version and a failed probe, and passes the instance environment through', { category: 'unit', reason: 'A missing workflow list subcommand and a probe that cannot run are different operational truths; merging them would let an environment fault masquerade as a version conclusion. The probes must also run with the adopted instance environment, otherwise a redirected instance is probed against the wrong state root.' }, async () => {
  const binary: EngineLocation = { path: '/opt/engines/chrys', source: 'selected', environment: { HOME: '/srv/home' }, notes: [] }
  const seen: Array<NodeJS.ProcessEnv | undefined> = []
  const respond = (version: ExecuteResult, listing: ExecuteResult) => async (_binary: string, options?: ExecuteOptions): Promise<ExecuteResult> => {
    seen.push(options?.env)
    return (options?.args ?? [])[0] === '--version' ? version : listing
  }

  const supported = await probeEngine(binary, respond(reply(0, '0.28.0\n'), reply(0, '{"workflows":[]}')))
  assert.deepEqual(supported, { path: '/opt/engines/chrys', version: '0.28.0', workflowList: true })
  assert.equal(seen.length, 2)
  for (const environment of seen) {
    assert.equal(environment?.HOME, '/srv/home', 'the adopted instance environment must override the ambient one')
    assert.ok(Object.keys(environment ?? {}).length > 1, 'the ambient environment must still be inherited, otherwise the engine cannot start')
  }

  const unsupported = await capture(() => probeEngine(binary, respond(reply(0, '0.28.0\n'), reply(2, '', "error: argument command: invalid choice: 'list' (choose from 'run, validate')"))))
  assert.match(unsupported.message, /引擎版本不支持 workflow list/)

  const spawnFailed = await capture(() => probeEngine(binary, async () => { throw new Error('spawn ENOENT') }))
  assert.match(spawnFailed.message, /探测失败/)

  const timedOut = await capture(() => probeEngine(binary, respond(reply(0, '0.28.0\n'), reply(null, '', '', true))))
  assert.match(timedOut.message, /探测失败/)
})

caseTest('terminate escalates from SIGTERM to SIGKILL for a child that ignores termination', { category: 'unit', reason: 'The engine must be stopped without leaving a live worker behind, and the escalation must stay bounded so cancellation cannot hang the caller.' }, async () => {
  const cooperative = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], { stdio: 'ignore' })
  const cooperativeExit = once(cooperative, 'exit')
  await once(cooperative, 'spawn')
  const startedAt = Date.now()
  const forced = await terminate(cooperative, 5000)
  await cooperativeExit
  assert.equal(forced, false, 'a child that honours SIGTERM must not need SIGKILL')
  assert.ok(Date.now() - startedAt < 5000, 'terminate must return within the grace window')

  if (process.platform !== 'win32') {
    const stubborn = spawn(process.execPath, ['-e', "process.on('SIGTERM', () => {}); process.stdout.write('ready\\n'); setTimeout(() => {}, 60000)"], { stdio: ['ignore', 'pipe', 'ignore'] })
    const stubbornReady = once(stubborn.stdout!, 'data')
    const stubbornExit = once(stubborn, 'exit')
    await stubbornReady
    const stubbornStart = Date.now()
    const killed = await terminate(stubborn, 300)
    await stubbornExit
    assert.equal(killed, true, 'a child that ignores SIGTERM must be force-killed')
    assert.ok(Date.now() - stubbornStart < 5000, 'SIGKILL escalation must stay bounded')
  }
})

caseTest('execute honours the caller termination grace so a teardown can force-kill within its budget', { category: 'unit', reason: 'The plugin teardown window is a few seconds and the host tears down this worker the moment dispose returns; the grace must be settable per execution or a stubborn engine is never SIGKILLed.' }, async () => {
  if (process.platform === 'win32') return
  const controller = new AbortController()
  let aborted = false
  const startedAt = Date.now()
  const result = await execute(process.execPath, {
    args: ['-e', "process.on('SIGTERM', () => {}); process.stderr.write('ready\\n'); setTimeout(() => {}, 60000)"],
    signal: controller.signal,
    termination: { graceMs: 300 },
    onStderrLine: line => { if (line === 'ready' && !aborted) { aborted = true; controller.abort() } },
  })
  const elapsed = Date.now() - startedAt
  assert.equal(result.code, null, 'a force-killed child reports no exit code')
  assert.ok(aborted, 'the child must have been signalled before it was force-killed')
  assert.ok(elapsed < 2_000, `the configured grace must bound the escalation (took ${elapsed}ms)`)
})

caseTest('execute streams stderr by line, strips ANSI and flushes the unterminated last line', { category: 'unit', reason: 'Engine subprocess stderr is a line stream; callers need whole, ANSI-free lines including a final line with no newline, delivered exactly once per line.' }, async () => {
  const lines: string[] = []
  const pids: Array<number | undefined> = []
  const result = await execute(process.execPath, {
    args: ['-e', "process.stderr.write('\\u001b[31mfirst\\u001b[0m\\nsecond\\nthird')"],
    onStderrLine: line => lines.push(line),
    onSpawn: pid => pids.push(pid),
  })
  assert.equal(result.code, 0)
  assert.deepEqual(lines, ['first', 'second', 'third'])
  assert.equal(pids.length, 1)
  assert.equal(typeof pids[0], 'number')
  assert.match(result.stderr, /first/)
})

caseTest('execute returns the exit code, truncates captured output and reports a real spawn failure', { category: 'unit', reason: 'Non-zero exits and truncation are ordinary outcomes the caller judges, while an unstartable binary must throw an error that names the path.' }, async () => {
  const failed = await execute(process.execPath, { args: ['-e', 'process.exit(3)'] })
  assert.equal(failed.code, 3)
  assert.equal(failed.timedOut, false)

  const truncated = await execute(process.execPath, { args: ['-e', "process.stdout.write('x'.repeat(4096))"], maxOutputBytes: 1024 })
  assert.equal(truncated.code, 0)
  assert.equal(truncated.stdout.length, 1024)
  assert.equal(truncated.truncated, true)

  const missing = await capture(() => execute(join(homedir(), '.local', 'bin', 'chrys-does-not-exist-xyz'), { args: ['--version'] }))
  assert.ok(missing.message.includes('chrys-does-not-exist-xyz'), 'the spawn error must name the binary path')
})

caseTest('the resolved launcher is launched and reports a version and workflow discovery capability', { category: 'unit', reason: 'The two-hop probe must agree with the CLI shape the installer ships: resolution, `--version` parsing and the `workflow list --json` discovery capability are one contract. A deterministic engine double pins that contract on every machine instead of only where an engine happens to be installed.' }, async () => {
  const home = await mkdtemp(join(tmpdir(), 'wd-engine-probe-'))
  try {
    for (const candidate of officialEnginePaths(process.platform, home, {})) {
      await mkdir(dirname(candidate), { recursive: true })
      await symlink(FAKE_ENGINE, candidate)
    }
    const binary = await resolveEngine({ env: {}, platform: process.platform, home })
    assert.equal(binary.source, 'official')
    const capability = await probeEngine(binary, execute)
    assert.equal(capability.workflowList, true)
    assert.match(capability.version, /^\d+\.\d+\.\d+$/)
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

caseTest('every engine subprocess a single call can start fits inside the host execution deadline', { category: 'unit', reason: 'The host terminates the plugin Worker as soon as its own per-call deadline expires, without waiting for the plugin to finish its SIGTERM/grace/SIGKILL escalation. If our own timeout plus termination grace is not strictly below that deadline, the Worker dies first, the child engine process is orphaned and the whole plugin becomes unusable — so the budgets must be provably smaller, not equal.' }, () => {
  const oneCommand = ENGINE_COMMAND_TIMEOUT_MS + ENGINE_COMMAND_TERMINATION_GRACE_MS
  assert.ok(oneCommand < HOST_PLUGIN_EXECUTION_DEADLINE_MS, `one command (${oneCommand}ms) must fit inside the host deadline (${HOST_PLUGIN_EXECUTION_DEADLINE_MS}ms)`)
  const longestChain = MAX_ENGINE_COMMANDS_PER_CALL * (PROBE_TIMEOUT_MS + ENGINE_COMMAND_TERMINATION_GRACE_MS)
  assert.ok(longestChain < HOST_PLUGIN_EXECUTION_DEADLINE_MS, `the two-hop probe (${longestChain}ms) must fit inside the host deadline (${HOST_PLUGIN_EXECUTION_DEADLINE_MS}ms)`)
})

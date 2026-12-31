// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { caseTest, checkpoint as assert } from '../../../../engineering/testing/flow-test.js'
import { waitFor } from '../../../../engineering/testing/async.js'
import { readPiConfiguration } from '../../../domain/agent-adapter-pi/src/client/configuration.js'
import { piConfigurationSources } from '../../../domain/agent-adapter-pi/src/client/configuration-files.js'
import { checkedPiCommand as checkedCommand } from '../../../domain/agent-adapter-pi/src/shared/protocol-contract.js'
import { AgentEnvironment, AgentEnvironmentBusyError } from '@icode-teams/plugin-sdk/node/local-terminal'
import type { WindowsAgentEnvironment } from '@icode-teams/plugin-sdk/node/process-environment'

caseTest('Pi independent resource reads never invoke the offline model catalog or parse unrelated models', {category:'unit',reason:'Real resource files and a failing catalog prove Skill paths, Hook scans and Plugin declarations remain readable without model lookup.'},async()=>{
  const root=await mkdtemp(join(tmpdir(),'teams-pi-independent-'))
  try{
    await writeFile(join(root,'settings.json'),JSON.stringify({skills:['./skills'],extensions:['./custom.ts']}));await writeFile(join(root,'models.json'),'{ malformed models')
    await mkdir(join(root,'extensions'));await writeFile(join(root,'extensions','local.ts'),'pi.on("tool_call", () => { throw Error("never execute") })')
    let calls=0;const run=(async()=>{calls++;throw new Error('offline catalog failed')}) as unknown as NonNullable<Parameters<typeof readPiConfiguration>[0]>['run']
    for(const category of ['skill','hook','plugin'] as const){const value=await readPiConfiguration({root,home:root,category,run});assert.equal(value.category,category);if(category==='skill')assert.deepEqual(value.configuredSkills,['./skills']);if(category==='hook')assert.equal(value.hooks?.length,1);if(category==='plugin')assert.equal(value.extensionFiles.length,1)}
    assert.equal(calls,0);assert.equal((await piConfigurationSources({root,version:'0.85.1'},'settings')).sources.length,1)
    const broken=await readPiConfiguration({root,category:'model',run});assert.equal(broken.readState?.model,'failed');assert.equal(broken.customModelsPresent,undefined);assert.ok(broken.diagnostics?.some(message=>message.includes('models.json')))
    await writeFile(join(root,'models.json'),'{}');const unavailable=await readPiConfiguration({root,category:'model',run});assert.equal(unavailable.readState?.model,'failed');assert.ok(unavailable.diagnostics?.some(message=>message.includes('offline model catalog')));assert.equal(calls,2)
  }finally{await rm(root,{recursive:true,force:true})}
})

caseTest('Agent environment refresh replaces and deletes persisted keys without mutating the host', { category: 'unit', reason: 'Independent persisted projections exercise added, changed and deleted entry variables, Windows casing and immutable per-operation snapshots.' }, async () => {
  const inherited = {Path:'old-path',ICODE_PI_COMMAND:'old-command',ICODE_PI_SCRIPT:'old-script',KEEP_SECRET:'private'}
  let latest: WindowsAgentEnvironment = {PATH:'new-path',PATHEXT:'.EXE',ICODE_PI_SCRIPT:'new-script'}
  const environment = new AgentEnvironment({platform:'win32',inherited:()=>inherited,readWindows:async()=>latest})
  const original = await environment.use(async value=>value)
  assert.equal(original.env.PATH,'old-path')
  await environment.refresh(async()=>{},()=>false)
  const fresh = await environment.use(async value=>value)
  assert.equal(fresh.env.ICODE_PI_COMMAND,undefined)
  assert.equal(fresh.env.Path,undefined)
  assert.equal(fresh.env.ICODE_PI_SCRIPT,'new-script')
  assert.equal(fresh.env.KEEP_SECRET,'private')
  assert.deepEqual({...fresh.patch.set},{PATH:'new-path',PATHEXT:'.EXE',ICODE_PI_SCRIPT:'new-script'})
  assert.equal(fresh.patch.unset.includes('ICODE_PI_COMMAND'),true)
  assert.equal(Object.isFrozen(fresh.env),true)
  assert.equal(inherited.ICODE_PI_COMMAND,'old-command')
  assert.equal(original.env.PATH,'old-path')
  let replaced=false
  await environment.refresh(async()=>{replaced=true},()=>true)
  assert.equal(replaced,false,'an unchanged refresh preserves the running context')
  assert.equal((await environment.use(async value=>value)).generation,fresh.generation)
  latest={PATH:'third-path',ICODE_OPENCODE_COMMAND:'new-opencode'}
  await environment.refresh(async()=>{},()=>false)
  const third=await environment.use(async value=>value)
  assert.equal(third.env.ICODE_PI_SCRIPT,undefined)
  assert.equal(third.env.ICODE_OPENCODE_COMMAND,'new-opencode')
  assert.equal(third.generation,fresh.generation+1)
})

caseTest('Agent environment refresh preserves active leases and makes read failures explicit until recovery', { category: 'unit', reason: 'Controlled concurrent operations prove refresh cannot change an in-flight invocation or silently reuse a previous snapshot after an OS read error.' }, async () => {
  let release!:()=>void, entered!:()=>void, failed=false, reads=0,persistedPath='new'
  const ready=new Promise<void>(resolve=>{entered=resolve}), held=new Promise<void>(resolve=>{release=resolve})
  const environment=new AgentEnvironment({platform:'win32',inherited:()=>({PATH:'old'}),readWindows:async()=>{reads++;if(failed)throw Error('registry denied');return {PATH:persistedPath}}})
  const operation=environment.use(async snapshot=>{entered();await held;assert.equal(snapshot.env.PATH,'old')})
  await ready
  await assert.rejects(environment.refresh(async()=>{},()=>false),AgentEnvironmentBusyError)
  assert.equal(reads,0)
  release();await operation
  await environment.refresh(async()=>{},()=>false)
  failed=true
  await assert.rejects(environment.refresh(async()=>{},()=>false),/registry denied/)
  await assert.rejects(environment.use(async value=>value),/registry denied/)
  failed=false
  await environment.refresh(async()=>{},()=>false)
  assert.equal(await environment.use(async value=>value.env.PATH),'new')
  persistedPath='newer'
  await assert.rejects(environment.refresh(async()=>{throw new AgentEnvironmentBusyError('active session')},()=>true),/active session/)
  assert.equal(await environment.use(async value=>value.env.PATH),'new')
})

caseTest('Concurrent Agent environment refreshes share one OS read and subsequent operations await publication', { category: 'unit', reason: 'A held native read proves ordinary operations cannot observe a partially refreshed environment and duplicate refreshes cannot overwrite newer state.' }, async () => {
  let release!:(value:WindowsAgentEnvironment)=>void, reads=0
  const held=new Promise<WindowsAgentEnvironment>(resolve=>{release=resolve})
  const environment=new AgentEnvironment({platform:'win32',readWindows:async()=>{reads++;return held}})
  const first=environment.refresh(async()=>{},()=>false),second=environment.refresh(async()=>{},()=>false)
  const pending=environment.use(async value=>value)
  release({PATH:'new'})
  await Promise.all([first,second])
  assert.equal(reads,1)
  assert.equal((await pending).env.PATH,'new')
  assert.equal((await pending).generation,1)
})

caseTest('Pi configuration distinguishes offline available models from absent custom model files and does not disclose credentials', { category: 'unit', reason: 'Native Pi user settings and offline catalog are projected into a safe read-only summary; tests run against a temporary user directory and injected CLI.' }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'teams-pi-config-'))
  try {
    await mkdir(join(root, 'extensions'))
    await writeFile(join(root, 'settings.json'), JSON.stringify({ theme: 'dark', defaultProvider: 'deepseek', defaultModel: 'native', skills: ['~/skills'], apiKey: 'do-not-expose' }))
    await writeFile(join(root, 'auth.json'), 'malformed credentials must never be read')
    await writeFile(join(root, 'extensions', 'git-ai.ts'), 'throw new Error("must never execute")')
    const run = (async (_command: string, args: string[]) => {
      assert.deepEqual(args.slice(-2), ['--offline', '--list-models'])
      return { stdout: 'provider  model  context  max-out  thinking  images\ndeepseek  native  1M  384K  yes  no\n', stderr: '' }
    }) as unknown as NonNullable<Parameters<typeof readPiConfiguration>[0]>['run']
    const value = await readPiConfiguration({ root, home: root, run })
    assert.equal(value.customModelsPresent, false)
    assert.deepEqual(value.models, [{ provider: 'deepseek', id: 'native' }])
    assert.equal(value.extensionFiles.length, 1)
    assert.equal(value.defaultModel, 'native')
    assert.equal(JSON.stringify(value).includes('do-not-expose'), false)
    assert.deepEqual(checkedCommand({ action: 'pi.config' }), { action: 'pi.config' })
    await assert.rejects(Promise.resolve().then(() => checkedCommand({ action: 'pi.config', root: '/' })), /invalid/)
    await writeFile(join(root, 'settings.json'), '{')
    const partial=await readPiConfiguration({root,run});assert.equal(partial.settingsPresent,undefined);assert.equal(partial.readState?.model,'partial');assert.ok(partial.diagnostics?.some(message=>message.includes('settings.json')));assert.deepEqual(partial.models,[{provider:'deepseek',id:'native'}])
  } finally { await rm(root, { recursive: true, force: true }) }
})

caseTest('Pi configuration reports failed model reads while preserving independent settings', { category: 'unit', reason: 'Malformed and failed native reads must be visible, not converted to absent configuration or empty models.' }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'teams-pi-format-'))
  try {
    const run = (async () => ({ stdout: 'unexpected output', stderr: '' })) as unknown as NonNullable<Parameters<typeof readPiConfiguration>[0]>['run']
    const malformed=await readPiConfiguration({root,run});assert.equal(malformed.readState?.model,'failed');assert.ok(malformed.diagnostics?.some(message=>message.includes('offline model catalog')))
    const failure = (async () => { throw new Error('native process failed') }) as unknown as typeof run
    const failed=await readPiConfiguration({root,run:failure});assert.equal(failed.readState?.model,'failed');assert.ok(failed.diagnostics?.length);assert.equal(failed.settingsPresent,false);assert.equal(failed.readState?.skill,'ready')
  } finally { await rm(root, { recursive: true, force: true }) }
})

caseTest('Pi Linux discovery locates CLI via version-manager paths beyond PATH and respects explicit L1 boundaries', { category: 'unit', reason: 'Isolated HOME and version-manager fixtures verify Linux discovery via resolveCliEntry, project handoff for verified installations, rejection of uncoordinated work actions, and explicit unsupported native/config capability boundaries.', timeout: 30000 }, async () => {
  const { realpath } = await import('node:fs/promises')
  const { pathToFileURL } = await import('node:url')
  const { Context } = await import('@deepseek-ai/cordis')
  const { observedTestContext } = await import('../../../../engineering/testing/observed-operation-flow.js')
  const { importFixtureModule } = await import('../../../../engineering/testing/fixture-module.js')
  const { linuxCliSearchDirectories } = await import('@icode-teams/plugin-sdk/node')
  const { checkedAdapterDescription } = await import('@icode-teams/plugin-sdk/foundation/agent-runtime')
  const { packAgentAdapterPi } = await import('../../../domain/agent-adapter-pi/pack.js')
  const { piSessionCapabilities } = await import('../../../domain/agent-adapter-pi/src/client/native-sessions.js')
  const { piConfigurationPort } = await import('../../../domain/agent-adapter-pi/src/client/ui/configuration-port.js')

  const root = await realpath(await mkdtemp(join(tmpdir(), 'teams-pi-linux-l1-')))
  const observed = observedTestContext('pi-linux-l1')
  try {
    const nvmBin = join(root, '.nvm', 'versions', 'node', 'v22.12.0', 'bin')
    await mkdir(nvmBin, { recursive: true })
    const searchDirs = await linuxCliSearchDirectories({ HOME: root, PATH: '' })
    assert.ok(searchDirs.includes(join(root, '.local', 'bin')))
    assert.ok(searchDirs.includes(nvmBin))

    const envSnapshot: NodeJS.ProcessEnv = { HOME: root, PATH: '' }
    if (process.platform === 'linux') {
      const piBin = join(nvmBin, 'pi')
      await writeFile(piBin, `#!/bin/sh\necho 0.85.1\n`, { mode: 0o755 })
    }
    const artifact = await packAgentAdapterPi('1.0.0-test', join(root, 'artifact.json'))
    const modulePath = join(root, 'business.mjs')
    await writeFile(modulePath, artifact.files['business.js'])
    const piAdapter = (await importFixtureModule(pathToFileURL(modulePath).href)).default
    const environment = new AgentEnvironment({ platform: 'linux', inherited: () => envSnapshot })
    const install = (ctx: InstanceType<typeof Context>) => piAdapter(ctx, undefined, environment)
    install.inject = ['observe']
    await observed.context.plugin(install)
    const service = observed.context.get('agent-adapter-pi') as { call(input: unknown, peer?: undefined, caller?: { componentId: string }): Promise<any> }

    const described = checkedAdapterDescription(await service.call({ action: 'adapter.describe' }), 'agent-adapter-pi')
    assert.equal(described.id, 'pi')
    assert.equal(described.nativeSessions, true)
    assert.equal(described.workSessions, true)
    assert.equal(described.actions.some(action => action.startsWith('work.') || action.startsWith('context.')), false)
    await assert.rejects(service.call({ action: 'work.capabilities' }), /execution coordinator/i)
    await assert.rejects(service.call({ action: 'context.capabilities' }), /invalid|does not own/i)

    assert.equal(piSessionCapabilities.operations.delete, false)
    assert.equal(piSessionCapabilities.operations.changes, false)
    assert.ok(piSessionCapabilities.reasons.delete && piSessionCapabilities.reasons.delete.length > 0)
    assert.ok(piSessionCapabilities.reasons.changes && piSessionCapabilities.reasons.changes.length > 0)

    const port = piConfigurationPort(async () => { throw new Error('unused') })
    assert.deepEqual(port.categories, ['model', 'skill'])
    assert.deepEqual(port.nativeOnly, ['hook', 'plugin'])
    assert.ok(port.unavailableReason?.('mcp')?.length)
    assert.ok(port.unavailableReason?.('agent')?.length)

    if (process.platform === 'linux') {
      const detected = await service.call({ action: 'adapter.skill-discovery' })
      assert.deepEqual(detected, { detected: true })
      const probe = await service.call({ action: 'adapter.probe' })
      assert.equal(probe.provider.detected, true)
      assert.equal(probe.provider.health, 'healthy')
      assert.equal(probe.provider.version, '0.85.1')
      assert.equal(probe.entry, join(nvmBin, 'pi'))
      const installation = { id: 'pi', entry: probe.entry, target: probe.target, version: probe.provider.version, configRoot: probe.configRoot, runtimeBindingDigest: probe.launch.binding }
      const capability = await service.call({ command: { action: 'work.capabilities' }, installation }, undefined, { componentId: 'agent-management' })
      assert.deepEqual(capability, { status: 'supported', nativePreparation: false })
      assert.equal(probe.configRoot, join(root, '.pi', 'agent'))
    }
  } finally {
    await observed.context.fiber.dispose()
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('Pi Windows npm .cmd shim resolves node + cli.js directly and rejects arbitrary batch scripts', { category: 'unit', reason: 'Verifies standard npm cmd-shim parsing for Pi on Windows without shell execution, and fail-closed rejection of non-npm batch scripts or mismatched package bin declarations.' }, async () => {
  const { resolveWindowsPiShim } = await import('../../../domain/agent-adapter-pi/src/client/windows-shim.js')
  const root = await mkdtemp(join(tmpdir(), 'teams-pi-win-shim-'))
  try {
    const pkgDir = join(root, 'node_modules', '@mariozechner', 'pi-coding-agent')
    const distDir = join(pkgDir, 'dist')
    await mkdir(distDir, { recursive: true })
    const cliJs = join(distDir, 'cli.js')
    await writeFile(cliJs, '#!/usr/bin/env node\nconsole.log("0.73.1")\n')
    await writeFile(join(pkgDir, 'package.json'), JSON.stringify({
      name: '@mariozechner/pi-coding-agent',
      version: '0.73.1',
      bin: { pi: 'dist/cli.js' },
    }))
    const shimPath = join(root, 'pi.cmd')
    await writeFile(shimPath, [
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
      'endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%"  "%dp0%\\node_modules\\@mariozechner\\pi-coding-agent\\dist\\cli.js" %*',
      '',
    ].join('\r\n'))

    const fakeNode = '/fake/node.exe'
    const resolved = await resolveWindowsPiShim(shimPath, async () => fakeNode, 'win32')
    assert.deepEqual(resolved, { command: fakeNode, args: [cliJs] })

    const badShim = join(root, 'bad.cmd')
    await writeFile(badShim, '@echo off\r\ncalc.exe\r\n')
    await assert.rejects(resolveWindowsPiShim(badShim, async () => fakeNode, 'win32'), /not a supported npm \.cmd launcher/)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('Pi configuration port redacts sensitive keys in models.json definition captures', {
  category: 'unit',
  reason: 'Regression test for P1 UI config port secret redaction: definition() for models.json must redact apiKey, headers, tokens, secrets, and env values without stripping non-sensitive provider definitions.',
}, async () => {
  const { piConfigurationPort } = await import('../../../domain/agent-adapter-pi/src/client/ui/configuration-port.js')
  const port = piConfigurationPort(async () => { throw new Error('unused') })
  const modelsContent = JSON.stringify({
    providers: {
      custom: {
        baseUrl: 'https://llm.example.com/v1',
        api: 'openai-completions',
        apiKey: 'sk-pi-secret-key',
        token: 'pi-tok-secret',
        headers: { Authorization: 'Bearer pi-bearer-secret', 'X-Org-Key': 'org-secret' },
        models: [
          {
            id: 'deepseek-r1',
            name: 'DeepSeek R1',
            headers: { 'X-Model-Secret': 'model-hdr-secret' },
          },
        ],
      },
    },
  })
  const doc = {
    resource: { id: 'models', name: '自定义 Provider 与模型', scope: '当前系统用户' },
    content: modelsContent,
    revision: 'rev-1',
    format: 'json',
    native: {},
  }
  const def = await port.definition!('model', doc, modelsContent)
  assert.equal(def.payload.kind, 'native')
  if (def.payload.kind === 'native') {
    for (const leaked of ['sk-pi-secret-key', 'pi-tok-secret', 'pi-bearer-secret', 'org-secret', 'model-hdr-secret']) {
      assert.equal(def.payload.content.includes(leaked), false, `Pi models.json definition must redact ${leaked}`)
    }
    const parsed = JSON.parse(def.payload.content) as any
    assert.equal(parsed.providers.custom.baseUrl, 'https://llm.example.com/v1')
    assert.equal(parsed.providers.custom.api, 'openai-completions')
    assert.equal(parsed.providers.custom.apiKey, '[REDACTED]')
    assert.equal(parsed.providers.custom.headers.Authorization, '[REDACTED]')
    assert.equal(parsed.providers.custom.models[0].id, 'deepseek-r1')
    assert.equal(parsed.providers.custom.models[0].headers['X-Model-Secret'], '[REDACTED]')
  }
})

caseTest('Pi native sessions guard double-send race, deduplicate concurrent resume without leaking processes, and abort+terminate on prompt timeout', {
  category: 'unit',
  reason: 'Regression test for P1 Pi native session concurrency, concurrent open() deduplication with no orphaned child process, and prompt timeout abort+terminate cleanup.',
  timeout: 30_000,
}, async () => {
  const { readFile, realpath } = await import('node:fs/promises')
  const { PiNativeSessions } = await import('../../../domain/agent-adapter-pi/src/client/native-sessions.js')
  const root = await realpath(await mkdtemp(join(tmpdir(), 'teams-pi-native-p1-')))
  const cwd = join(root, 'workspace')
  const sessionDir = join(root, 'sessions', 'proj')
  const sessionId = 'pi-sess-1'
  const sessionFile = join(sessionDir, 'pi-sess-1.jsonl')
  const logFile = join(root, 'pi-rpc.jsonl')
  const scriptFile = join(root, 'pi-rpc-fixture.mjs')
  await Promise.all([cwd, sessionDir].map(dir => mkdir(dir, { recursive: true })))
  await writeFile(
    sessionFile,
    JSON.stringify({ type: 'session', version: 3, id: sessionId, cwd }) + '\n',
  )
  const releaseModelFile = join(root, 'release-model.flag')
  await writeFile(
    scriptFile,
    `import { createInterface } from 'node:readline'
import { appendFileSync, existsSync } from 'node:fs'
const logFile = ${JSON.stringify(logFile)}
const releaseModelFile = ${JSON.stringify(releaseModelFile)}
const sessionId = ${JSON.stringify(sessionId)}
const log = (entry) => appendFileSync(logFile, JSON.stringify({ pid: process.pid, ...entry }) + '\\n')
log({ event: 'spawn' })
const rl = createInterface({ input: process.stdin })
const reply = (id, data, success = true) => process.stdout.write(JSON.stringify({ type: 'response', id, success, data }) + '\\n')
rl.on('line', async (line) => {
  if (!line.trim()) return
  const msg = JSON.parse(line)
  log({ event: 'cmd', type: msg.type, modelId: msg.modelId, message: msg.message })
  if (msg.type === 'get_state') {
    await new Promise(r => setTimeout(r, 80))
    reply(msg.id, { sessionId, isStreaming: false })
  } else if (msg.type === 'get_messages') {
    reply(msg.id, { messages: [] })
  } else if (msg.type === 'set_model') {
    while (!existsSync(releaseModelFile)) {
      await new Promise(r => setTimeout(r, 10))
    }
    if (msg.modelId === 'fail-model') {
      reply(msg.id, undefined, false)
    } else {
      reply(msg.id, { ok: true })
    }
  } else if (msg.type === 'prompt') {
    if (msg.message === 'hang-prompt') {
      return
    }
    reply(msg.id, { accepted: true })
    setTimeout(() => process.stdout.write(JSON.stringify({ type: 'agent_settled' }) + '\\n'), 20)
  } else if (msg.type === 'abort') {
    log({ event: 'abort-received' })
    reply(msg.id, { aborted: true })
  }
})
`,
  )

  const service = new PiNativeSessions({ command: process.execPath, args: [scriptFile] }, root, 300)
  try {
    const [first, second] = await Promise.all([
      service.call({ action: 'native.resume', sessionId }),
      service.call({ action: 'native.resume', sessionId }),
    ])
    assert.equal(first.session.id, sessionId)
    assert.equal(second.session.id, sessionId)
    const afterResumeEvents = (await readFile(logFile, 'utf8')).trim().split('\n').map(l => JSON.parse(l))
    const spawns = afterResumeEvents.filter(e => e.event === 'spawn')
    assert.equal(spawns.length, 1, 'concurrent native.resume must spawn only one Pi RPC child process')
    const firstPid = spawns[0].pid as number

    const failingSend = service.call({
      action: 'native.send',
      sessionId,
      message: 'first',
      parameters: { model: 'prov/fail-model' },
    })
    await waitFor(
      async () => (await readFile(logFile, 'utf8')).trim().split('\n').filter(Boolean).map(l => JSON.parse(l)),
      entries => entries.some(e => e.event === 'cmd' && e.type === 'set_model'),
      'pi child received set_model command',
    )
    await assert.rejects(
      service.call({ action: 'native.send', sessionId, message: 'concurrent-second' }),
      /Wait for Pi to settle/,
    )
    await Promise.all([
      assert.rejects(failingSend, /Native request rejected/),
      writeFile(releaseModelFile, 'release'),
    ])
    const accepted = await service.call({ action: 'native.send', sessionId, message: 'ok-after-rollback' })
    assert.deepEqual(accepted, { accepted: true })
    await waitFor(
      () => service.call({ action: 'native.read', sessionId }) as Promise<{ session: { status: string } }>,
      snap => snap.session.status === 'idle',
      'pi session settled after ok-after-rollback',
    )

    await assert.rejects(
      service.call({ action: 'native.send', sessionId, message: 'hang-prompt' }),
      /Native result is unknown/,
    )
    const snapAfterTimeout = await service.call({ action: 'native.read', sessionId })
    assert.equal(snapAfterTimeout.connection, 'disconnected')
    await waitFor(
      () => {
        try { process.kill(firstPid, 0); return false }
        catch (err) { return (err as NodeJS.ErrnoException).code === 'ESRCH' }
      },
      Boolean,
      'pi fixture child exited after timeout',
    )
    assert.throws(() => process.kill(firstPid, 0), { code: 'ESRCH' })
    const finalEvents = (await readFile(logFile, 'utf8')).trim().split('\n').map(l => JSON.parse(l))
    assert.ok(finalEvents.some(e => e.event === 'cmd' && e.type === 'abort'), 'prompt timeout must write abort before terminating')
  } finally {
    await service.dispose()
    await rm(root, { recursive: true, force: true })
  }
})


caseTest('Pi partial Hook scans preserve readable extensions and ignore unrelated invalid settings fields', {category:'unit',reason:'Real invalid UTF-8 and malformed independent fields preserve valid declarations, report partial status and never execute extension code.'},async()=>{
  const root=await mkdtemp(join(tmpdir(),'pi-partial-read-'))
  try{
    await writeFile(join(root,'settings.json'),JSON.stringify({skills:['./good'],extensions:false}));await mkdir(join(root,'extensions'));await writeFile(join(root,'extensions/bad.ts'),Buffer.from([255]));await writeFile(join(root,'extensions/good.ts'),'pi.on("tool_call",()=>{})')
    const skill=await readPiConfiguration({root,home:root,category:'skill'});assert.deepEqual(skill.configuredSkills,['./good']);assert.equal(skill.readState?.skill,'ready');assert.deepEqual(skill.diagnostics,[])
    const hooks=await readPiConfiguration({root,home:root,category:'hook'});assert.equal(hooks.hooks?.length,1);assert.equal(hooks.readState?.hook,'partial');assert.ok(hooks.diagnostics?.some(message=>message.includes('bad.ts')))
    await writeFile(join(root,'models.json'),'malformed');const files=await piConfigurationSources({root,version:'0.85.1'});assert.deepEqual(files.sources.map(source=>source.document.key),['settings','models']);assert.equal(files.sources[1].document.rawFile,true);assert.ok(files.diagnostics.length)
    assert.equal((await piConfigurationSources({root,version:'0.85.1'},'models')).sources[0].document.rawFile,true)
  }finally{await rm(root,{recursive:true,force:true})}
})

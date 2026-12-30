// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { caseTest } from '../../../../engineering/testing/flow-test.js'
import { testAgentExtensions } from '../../support/agent-management/extension-registry-fixture.js'
import { getActiveRemoteDesktop, setActiveRemoteDesktop, type RemoteDesktopCapabilities } from '../../../../framework/shared/plugin-contracts/remote-delegation.js'
import { withRemoteTools } from '@icode-teams/plugin-sdk/node/local-terminal'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, readdir, rm, writeFile, readFile, realpath, open } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { writeNativeExecutable } from '../../../../engineering/testing/native-executable-fixture.js'
import { CodexNativeSessions } from '../../../domain/agent-adapter-codex/src/client/native-sessions.js'
import { ChrysNativeSessions, chrysRequestError, nativeInitializeTimeoutMs, nativeSessionTimeoutMs } from '../../../domain/agent-adapter-icode/src/client/native-sessions.js'
import { PiNativeSessions } from '../../../domain/agent-adapter-pi/src/client/native-sessions.js'
import {
  openCodeItems,
  OpenCodeNativeSessions
} from '../../../domain/agent-adapter-opencode/src/client/native-sessions.js'
import { checkedSessionCommand } from '@icode-teams/plugin-sdk/foundation/agent-runtime/native-session'
import { checkedAdapterDescription } from '@icode-teams/plugin-sdk/foundation/agent-runtime/adapter'
import { ChrysSessionExports } from '../../../domain/agent-adapter-icode/src/client/session-export.js'
import { SessionJson } from '../../../domain/agent-adapter-icode/src/client/session-json.js'
import { createHash, randomUUID } from 'node:crypto'
import { chmod, rename, symlink } from 'node:fs/promises'
import type { SessionExportPage, SessionExportMetadata } from '@icode-teams/plugin-sdk/foundation/agent-runtime/session-export'
import { receiverReportNativeFixture } from '../../support/data-platform/receiver-report-native.fixture.js'
import { checkedSessionImportBaselineCommand, checkedSessionImportBaselineOpenResult } from '@icode-teams/plugin-sdk/foundation/agent-runtime/session-import-baseline'
import { bindSessionInvocation, readSessionInvocation, readSessionBinding } from '../../../domain/agent-adapter-icode/src/client/session-invocation.js'
import { checkedWorkInvocationContext, checkWorkInvocationAuthority } from '@icode-teams/plugin-sdk/foundation/agent-runtime'
import type { ChrysInstallation } from '../../../domain/agent-adapter-icode/src/client/discovery.js'
import { stageImportSnapshot, mappedDirectory } from '../../../domain/agent-adapter-icode/src/client/import-snapshot.js'
import { checkedSessionImportCommand, type SessionImportPlan } from '@icode-teams/plugin-sdk/foundation/agent-runtime/session-import'
import { SessionImportCoordinator } from '../../../foundation/agent-execution/src/client/session-import.js'
import { SessionImportBaselineCoordinator } from '../../../foundation/agent-execution/src/client/session-import-baseline.js'
import { sessionImportBaselineExportOwner } from '../../../domain/agent-adapter-icode/src/client/session-import.js'
import { AgentAdapterRegistry } from '@icode-teams/plugin-sdk/foundation/agent-runtime/adapter-registry'
import { importDigest, readImportRecord, saveImportRecord } from '@icode-teams/plugin-sdk/node/agent-runtime-utils'
import { readSessionImportProvenance } from '../../../domain/agent-adapter-icode/src/client/import-provenance.js'
import { checkedSessionImportProvenance, sessionImportProvenanceFile, type SessionImportProvenance } from '@icode-teams/plugin-sdk/foundation/agent-runtime/session-import-provenance'
import { nativeImportProbe, runImportProbe } from '../../../domain/agent-adapter-icode/src/client/import-native-probe.js'
import { resumeChrysTerminal } from '../../../domain/agent-adapter-icode/src/client/session-terminal.js'
import { savedPreparationHistory } from '../../../domain/agent-adapter-icode/src/client/preparation-history.js'
import { ChrysNativeConnections } from '../../../domain/agent-adapter-icode/src/client/native-connections.js'

async function checkRemoteNativeEnvironment(adapter: 'codex' | 'icode') {
  const root = await mkdtemp(join(tmpdir(), 'remote-native-'))
  const previous = getActiveRemoteDesktop()
  const script = join(root, 'engine.cjs')
  const output = join(root, 'observed.json')
  const originalPath = process.env.PATH
  const values = { PATH: root + ':/usr/bin:/bin', SSL_CERT_FILE: join(root, 'ca.pem'), HTTPS_PROXY: 'http://proxy.invalid', NO_PROXY: 'remote.invalid', CODEX_HOME: join(root, 'other') }
  try {
    await writeFile(script, `
      const env = process.env
      require('node:fs').writeFileSync(${JSON.stringify(output)}, JSON.stringify({
        path: env.PATH === ${JSON.stringify(values.PATH)}, ca: env.SSL_CERT_FILE === ${JSON.stringify(values.SSL_CERT_FILE)},
        proxy: env.HTTPS_PROXY === ${JSON.stringify(values.HTTPS_PROXY)}, noProxy: env.NO_PROXY,
        home: process.argv[2] === 'acp' ? env.HOME : env.CODEX_HOME
      }))
      require('node:readline').createInterface({ input: process.stdin }).on('line', line => {
        const { id, method } = JSON.parse(line)
        if (id === undefined) return
        const result = method === 'initialize' ? { protocolVersion: 1, agentInfo: { version: '0.39.0' } } : { data: [], sessions: [] }
        console.log(JSON.stringify({ jsonrpc: '2.0', id, result }))
      })
    `)
    setActiveRemoteDesktop({
      endpointId: 'remote-native',
      toolEnvironment: async () => ({ generation: 1, attempt: 1, state: 'ready', values }),
    } as unknown as RemoteDesktopCapabilities)
    const options = { entry: process.execPath, args: [script], version: '0.39.0' }
    const run = withRemoteTools(async (command: { action: 'native.list' }, isolation?: 'replace' | 'restricted') => {
      const sessions = adapter === 'codex'
        ? new CodexNativeSessions({ ...options, configRoot: root, resolveEnv: async () => ({ NO_PROXY: 'explicit.invalid' }) })
        : new ChrysNativeSessions({
          ...options, environment: { HOME: root }, unsetEnvironment: ['NO_PROXY'],
          ...(isolation === 'replace' ? { environmentMode: 'replace' as const } : {}),
          ...(isolation === 'restricted' ? { inheritRemoteTools: false } : {}),
        })
      try {
        await sessions.call({ ...command, cwd: root })
        return JSON.parse(await readFile(output, 'utf8'))
      } finally { await sessions.dispose() }
    }, adapter === 'codex' ? { environmentKeys: ['CODEX_HOME'] } : undefined)
    assert.deepEqual(await run({ action: 'native.list' }), {
      path: true, ca: true, proxy: true, home: root,
      ...(adapter === 'codex' ? { noProxy: 'explicit.invalid' } : {}),
    })
    if (adapter === 'icode') {
      for (const isolation of ['replace', 'restricted'] as const) {
        assert.deepEqual(await run({ action: 'native.list' }, isolation), { path: false, ca: false, proxy: false, home: root })
      }
    }
    assert.equal(process.env.PATH, originalPath)
  } finally {
    setActiveRemoteDesktop(previous)
    await rm(root, { recursive: true, force: true })
  }
}

if (process.platform === 'linux') caseTest('Codex app-server inherits the remote shell while keeping instance and auth overrides', {
  category: 'unit', reason: 'A real child answers native.list and records its launch environment.',
}, () => checkRemoteNativeEnvironment('codex'))

if (process.platform === 'linux') caseTest('iCode ACP inherits the remote shell while keeping isolated HOME and explicit removals', {
  category: 'unit', reason: 'A real child answers native.list and records its launch environment.',
}, () => checkRemoteNativeEnvironment('icode'))

caseTest('iCode installation retirement clears old sessions and fences late connection creation without restarting Core', {
  category: 'unit', reason: 'The production connection registry must retire only the upgraded installation, reject obsolete admission and allow both new and restored sessions on the replacement.',
}, async () => {
  const pool = new ChrysNativeConnections(), calls: string[] = [], disposed: string[] = []
  const connection = (name: string) => ({ hasConnectedSession: () => false, dispose: async () => { disposed.push(name) }, call: async () => { calls.push(name); return name } })
  await pool.call('icode', '0.38', { action: 'native.create' }, async () => connection('old'))
  await pool.call('other', '0.38', { action: 'native.create' }, async () => connection('other'))
  let finish!: (value: ReturnType<typeof connection>) => void
  const oldGeneration = pool.generation('icode')
  const late = pool.call('icode', '0.38', { action: 'native.resume', sessionId: 'old-session' }, () => new Promise(resolve => { finish = resolve }))
  const rejected = assert.rejects(late, /installation changed/)
  const retirement = pool.invalidate('icode')
  await assert.rejects(pool.call('icode', '0.39', { action: 'native.create' }, async () => connection('premature')), /installation changed/)
  finish(connection('late-old')); await retirement; await rejected
  assert.deepEqual(disposed.sort(), ['late-old', 'old'])
  await assert.rejects(pool.call('icode', '0.38', { action: 'native.create' }, async () => connection('obsolete'), oldGeneration), /installation changed/)
  await pool.call('icode', '0.39', { action: 'native.create' }, async () => connection('new'))
  await pool.call('icode', '0.39', { action: 'native.resume', sessionId: 'old-session' }, async () => connection('restored'))
  await pool.call('other', '0.38', { action: 'native.create' }, async () => connection('unused'))
  await assert.rejects(pool.call('icode', '0.40', { action: 'native.create' }, async () => connection('wrong')), /previous installation/)
  assert.deepEqual(calls, ['old', 'other', 'new', 'restored', 'other'])
  await pool.dispose()
})

caseTest('Installation cleanup refuses connected sessions and pending calls before retiring idle services', {
  category:'unit', reason:'A controlled native request pauses between admission and attaching its first session.',
},async()=>{
  const pool = new ChrysNativeConnections()
  let connected=false, closed=0, resume!:()=>void, begin!:()=>void
  const entered = new Promise<void>(resolve=>{begin=resolve})
  const request = pool.call('a','old',{action:'native.create'},async()=>({
    async call() { await new Promise<void>(done=>{ resume=done; begin() }); connected=true },
    hasConnectedSession:()=>connected,
    async dispose() { closed++ },
  }))
  await entered
  await assert.rejects(pool.retireInstallations(['a']),{code:'session-reopened'})
  resume()
  await request
  await assert.rejects(pool.retireInstallations(['a']),{code:'session-reopened'})
  assert.equal(closed,0)
  connected=false
  await pool.retireInstallations(['a'])
  assert.equal(closed,1)
  await pool.dispose()
})

caseTest('Retry only failed old ACP closes without retiring replacements or another installation', {
  category:'unit', reason:'Exercise the production connection pool with controlled disposal failures and a new generation.',
},async()=>{
  const pool = new ChrysNativeConnections(), closed: string[] = []
  let broken = true
  const connection = (name:string) => async () => ({
    hasConnectedSession:()=>false, call:async()=>({name}),
    dispose:async()=>{ closed.push(name); if (name==='old' && broken) throw Error('close blocked') },
  })
  await pool.call('a','v1',{action:'native.create'},connection('old'))
  await pool.call('b','v1',{action:'native.create'},connection('other'))
  await pool.call('a','v1',{action:'native.resume',sessionId:'history'},connection('restored'))
  const generation = pool.generation('a')
  await assert.rejects(pool.retireInstallations(['a']), /retirement failed/)
  assert.equal(pool.generation('a'), generation + 1)
  assert.deepEqual(closed, ['old', 'restored', 'old'])
  await pool.call('a','v2',{action:'native.create'},connection('replacement'))
  broken = false
  assert.deepEqual(await pool.call('a','v2',{action:'native.create'},connection('unused')), {name:'replacement'})
  assert.deepEqual(closed, ['old', 'restored', 'old'])
  await pool.dispose()
  assert.deepEqual(closed.slice(3).sort(), ['old','other','replacement'])
})

caseTest('iCode retirement fences a restore paused in disposal and reports late cleanup failure', {category:'unit',reason:'Deferred disposal and opening expose stale finally callbacks; neither may delete a replacement connection or turn a failed close into successful cleanup.'},async()=>{
  const pool=new ChrysNativeConnections();let release!:()=>void,closes=0
  const old={hasConnectedSession:()=>false,call:async()=>({}),dispose:async()=>{if(++closes===1)await new Promise<void>(resolve=>{release=resolve})}}
  await pool.call('icode','old',{action:'native.resume',sessionId:'saved'},async()=>old)
  const stale=pool.call('icode','old',{action:'native.resume',sessionId:'saved'},async()=>{throw Error('obsolete creation must not execute')})
  const rejected=assert.rejects(stale,/installation changed/)
  await pool.invalidate('icode')
  const replacement={hasConnectedSession:(id:string)=>id==='saved',call:async()=>({replacement:true}),dispose:async()=>{}}
  await pool.call('icode','new',{action:'native.resume',sessionId:'saved'},async()=>replacement)
  release();await rejected
  assert.deepEqual(await pool.call('icode','new',{action:'native.send',sessionId:'saved',message:'continue'},async()=>{throw Error('replacement was removed')}),{replacement:true})
  let opened!:(value:typeof replacement)=>void
  const pending=pool.call('late','old',{action:'native.create'},()=>new Promise(resolve=>{opened=resolve}))
  const failedRequest=assert.rejects(pending,/obsolete connection cleanup failed/)
  const cleanup = pool.invalidate('late')
  let lateCloses=0
  opened({...replacement,dispose:async()=>{if (++lateCloses === 1) throw Error('close failed')}})
  await failedRequest
  await cleanup
  assert.equal(lateCloses,2)
  await pool.dispose()
  const stopping=new ChrysNativeConnections()
  const opening=stopping.call('icode','new',{action:'native.create'},()=>new Promise(resolve=>{opened=resolve}))
  const rejectedOpening=assert.rejects(opening,/obsolete connection cleanup failed/)
  const rejectedStop=assert.rejects(stopping.dispose(),/native connection cleanup failed/)
  opened({...replacement,dispose:async()=>{throw Error('shutdown close failed')}})
  await rejectedOpening;await rejectedStop
})
import { planSessionRestore } from '../../../domain/agent-adapter-icode/src/client/session-restore.js'

caseTest('iCode cold restore matches saved-model and current-binding precedence without reusing stale registries', {
  category: 'unit', reason: 'Controlled real ACP subprocesses cache profile files at startup and implement native load/set-model contracts; no external model is called. Exercises connection ownership, actual metadata rereads, and preserved history.',
}, async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'icode-resume-model-')))
  t.after(() => rm(root, { recursive: true, force: true }))
  for (const scenario of [
    { role: 'QA', oldBinding: null, binding: null, defaultModel: 'B', expected: 'A' },
    { role: 'Code', oldBinding: 'A', binding: 'A', defaultModel: 'B', expected: 'A' },
    { role: 'Code', oldBinding: 'A', binding: 'B', defaultModel: 'A', expected: 'B' },
    { role: 'Code', oldBinding: 'A', binding: 'B', defaultModel: 'B', expected: 'B' },
    { role: 'Code', oldBinding: 'A', binding: 'B', defaultModel: 'B', expected: 'A', explicit: 'A' },
    { role: 'Code', oldBinding: 'A', binding: 'B', defaultModel: 'B', expected: 'C', explicit: 'C' },
    { role: 'Code', oldBinding: 'A', binding: 'B', defaultModel: 'B', expected: 'B', deletedA:true },
  ]) {
    const sessionId = randomUUID(), settings = join(root, sessionId + '.settings'), saved = join(root, sessionId + '.saved'), calls = join(root, sessionId + '.calls'), entry = join(root, sessionId + '.cjs')
    await writeFile(settings, JSON.stringify({ role: scenario.role, binding: scenario.oldBinding, model: 'A' }))
    await writeFile(saved, JSON.stringify({ sessionId, cwd: root, role: scenario.role, model: 'A' }))
    await writeFile(entry, `const fs=require('node:fs');const cfg=JSON.parse(fs.readFileSync(${JSON.stringify(settings)},'utf8'));let runtime;const save=()=>fs.writeFileSync(${JSON.stringify(saved)},JSON.stringify({sessionId:${JSON.stringify(sessionId)},cwd:${JSON.stringify(root)},...runtime}));require('node:readline').createInterface({input:process.stdin}).on('line',line=>{const q=JSON.parse(line);fs.appendFileSync(${JSON.stringify(calls)},JSON.stringify({pid:process.pid,method:q.method})+'\\n');let result={};
if(q.method==='initialize')result={protocolVersion:1,agentInfo:{version:'0.38.0'}};
else if(q.method==='_profiles/agents/list')result={agents:[{name:cfg.role}]};
else if(q.method==='_profiles/agents/read')result={profile:{name:cfg.role,model:{profile_id:cfg.binding}}};
else if(q.method==='_profiles/models/list')result={models:[{id:'A'},{id:'B'},{id:'C'}].filter(row=>!${!!scenario.deletedA}||row.id!=='A')};
else if(q.method==='session/list')result={sessions:[{sessionId:${JSON.stringify(sessionId)},cwd:${JSON.stringify(root)}}]};
else if(q.method==='session/load'){runtime={role:cfg.role,model:cfg.binding||cfg.model}}
else if(q.method==='session/set_model'){runtime.model=q.params.modelId}
else if(q.method==='_chrys/session_runtime')result={sessionId:q.params.sessionId,agentProfile:runtime.role,modelProfileId:runtime.model,runtimeDetails:{model:{profile_id:runtime.model}}};
else if(q.method==='_session/history')result={messages:[{role:'user',contents:[{type:'text',text:'Original history'}]}]};
process.stdout.write(JSON.stringify({jsonrpc:'2.0',id:q.id,result})+'\\n')}).on('close',()=>{if(runtime)save()})`)
    const pool = new ChrysNativeConnections()
    const factory = async () => new ChrysNativeSessions({ entry: process.execPath, args: [entry], version: '0.38.0', environment: {}, processCwd: root, savedSession: async native => {
      const value = JSON.parse(await readFile(saved, 'utf8'))
      assert.equal(value.sessionId, native.sessionId); assert.equal(value.cwd, native.cwd)
      return { configuration: { role: value.role, model: value.model } }
    } })
    try {
      await pool.call('installation', 'binding', { action: 'native.options' }, factory)
      await writeFile(settings, JSON.stringify({ role: scenario.role, binding: scenario.binding, model: scenario.defaultModel }))
      const command = { action: 'native.resume' as const, sessionId, cwd: root, ...(scenario.explicit ? { parameters: { model: scenario.explicit } } : {}) }
      const [restored, duplicate] = await Promise.all([pool.call('installation', 'binding', command, factory), pool.call('installation', 'binding', command, factory)])
      const expected = scenario.explicit ?? scenario.expected
      assert.equal(restored.session.id, sessionId); assert.equal(restored.session.cwd, root)
      assert.equal(restored.connection, 'connected'); assert.deepEqual(restored, duplicate)
      assert.equal(restored.items[0].text, 'Original history')
      assert.deepEqual(JSON.parse(await readFile(saved, 'utf8')), { sessionId, cwd: root, role: scenario.role, model: expected })
      const before = (await readFile(calls, 'utf8')).trim().split('\n').map(line => JSON.parse(line))
      assert.equal(new Set(before.map(row => row.pid)).size, expected==='A'?2:3)
      assert.equal(before.filter(row => row.method === 'session/load').length, expected==='A'?1:2)
      await writeFile(settings, JSON.stringify({ role: scenario.role, binding: expected === 'A' ? 'B' : 'A', model: 'B' }))
      await pool.call('installation', 'binding', command, factory)
      assert.equal((await readFile(calls, 'utf8')).trim().split('\n').filter(line => JSON.parse(line).method === 'session/load').length, expected==='A'?1:2)
      await assert.rejects(pool.call('installation', 'different-binding', command, factory), /previous installation/)
      await pool.call('installation', 'binding', { action: 'native.send', sessionId, message: 'Continue' }, factory)
    } finally { await pool.dispose() }
  }
})

caseTest('iCode native connection ownership preserves other sessions and cancels pending restores on disposal', {
  category: 'unit', reason: 'Controlled connection ports test the pool ownership and shutdown races independently of native startup or models.',
}, async () => {
  const pool = new ChrysNativeConnections(), connections: Array<{ sessions: Set<string>; disposed: boolean }> = []
  let admit!: () => void, pendingReject!: (error: Error) => void
  const pendingAdmitted = new Promise<void>(resolve => { admit = resolve })
  const factory = async () => {
    const value = { sessions: new Set<string>(), disposed: false }; connections.push(value)
    return {
      hasConnectedSession: (id: string) => value.sessions.has(id),
      call: async (command: import('@icode-teams/plugin-sdk/foundation/agent-runtime/native-session').SessionCommand) => {
        if (command.sessionId === 'pending') {
          admit()
          await new Promise<void>((_resolve, reject) => { pendingReject = reject })
        }
        if (command.action === 'native.resume' || command.action === 'native.create') value.sessions.add(command.sessionId ?? 'created')
        return { sessionId: command.sessionId }
      },
      dispose: async () => { value.disposed = true; value.sessions.clear(); pendingReject?.(new Error('owned connection closed')) },
    }
  }
  await pool.call('installation', 'binding', { action: 'native.create' }, factory)
  await pool.call('installation', 'binding', { action: 'native.resume', sessionId: 'restored' }, factory)
  assert.equal(connections.length, 2)
  await pool.call('installation', 'binding', { action: 'native.resume', sessionId: 'created' }, factory)
  assert.equal(connections.length, 2)
  assert.equal(connections[0].disposed, false)
  const pending = pool.call('installation', 'binding', { action: 'native.resume', sessionId: 'pending' }, factory)
  const rejected = assert.rejects(pending, /owned connection closed/)
  await pendingAdmitted
  await assert.rejects(pool.call('installation', 'binding', { action: 'native.resume', sessionId: 'pending', cwd: '/different' }, factory), /target changed/)
  await assert.rejects(pool.call('installation', 'binding', { action: 'native.send', sessionId: 'pending', message: 'blocked' }, factory), /仍在恢复/)
  await pool.dispose(); await rejected
  assert.ok(connections.every(value => value.disposed))
  await assert.rejects(pool.call('installation', 'binding', { action: 'native.options' }, factory), /stopping/)
})

caseTest('iCode restore fails closed on unavailable models and mismatched runtime or durable selectors', {
  category: 'unit', reason: 'Protocol selection and failure admission must not turn a rejected restore into a connected session or silently select a new default. Uses real stdio and saved metadata fixtures without a model.',
}, async t => {
  const saved = { role: 'Code', model: 'A' }
  const request = async (method: string) => method === '_profiles/agents/read' ? { profile: { name: 'Code', model: { profile_id: 'missing' } } } : { models: [{ id: 'A' }, { id: 'B' }] }
  assert.deepEqual(await planSessionRestore(request, saved), saved)
  assert.deepEqual(await planSessionRestore(request, saved, { model: 'B' }), { role: 'Code', model: 'B' })
  await assert.rejects(planSessionRestore(request, { ...saved, model: 'deleted' }), /模型已不存在/)
  await assert.rejects(planSessionRestore(request, saved, { model: 'deleted' }), /模型已不存在/)
  await assert.rejects(planSessionRestore(async () => { throw new Error('native profiles failed') }, saved), /native profiles failed/)
  const root = await realpath(await mkdtemp(join(tmpdir(), 'icode-resume-rejected-'))), sessionId = randomUUID(), entry = join(root, 'engine.cjs')
  t.after(() => rm(root, { recursive: true, force: true }))
  await writeFile(entry, `require('node:readline').createInterface({input:process.stdin}).on('line',line=>{const q=JSON.parse(line);let result={};if(q.method==='initialize')result={protocolVersion:1,agentInfo:{version:'0.38.0'}};else if(q.method==='session/list')result={sessions:[{sessionId:${JSON.stringify(sessionId)},cwd:${JSON.stringify(root)}}]};else if(q.method==='_profiles/agents/read')result={profile:{name:'Code',model:{profile_id:'B'}}};else if(q.method==='_profiles/models/list')result={models:[{id:'A'},{id:'B'}]};else if(q.method==='_chrys/session_runtime')result={sessionId:q.params.sessionId,agentProfile:'Code',modelProfileId:'B',runtimeDetails:{model:{profile_id:process.env.WRONG_RUNTIME?'A':'B'}}};process.stdout.write(JSON.stringify({jsonrpc:'2.0',id:q.id,result})+'\\n')})`)
  for (const wrongRuntime of [false, true]) {
    const connection = new ChrysNativeSessions({ entry: process.execPath, args: [entry], version: '0.38.0', environment: wrongRuntime ? { WRONG_RUNTIME: '1' } : {}, processCwd: root, savedSession: async () => ({ configuration: saved }) })
    try {
      await assert.rejects(connection.call({ action: 'native.resume', sessionId, cwd: root }), wrongRuntime ? /运行时角色或模型/ : /未保存恢复计划/)
      assert.equal(connection.hasConnectedSession(sessionId), false)
      await assert.rejects(connection.call({ action: 'native.send', sessionId, message: 'must not run' }), /Resume the native iCode session first/)
    } finally { await connection.dispose() }
  }
})

caseTest('concurrent native receipt reads and replacements preserve ordered complete records', {
  category: 'unit', reason: 'Real atomic file replacement must serialize with receipt reads and ACL inspection, including Windows readers that otherwise deny rename.',
}, async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'native-receipt-concurrent-')))
  t.after(() => rm(root, { recursive: true, force: true }))
  const path = join(root, 'receipt.json')
  await saveImportRecord(path, { revision: 0, body: 'initial' })
  const operations: Promise<unknown>[] = []
  for (let revision = 1; revision <= 16; revision++) {
    const value = { revision, body: `revision-${revision}-`.repeat(1000) }
    operations.push(saveImportRecord(path, value))
    operations.push(readImportRecord(path).then(actual => assert.deepEqual(actual, value)))
  }
  await Promise.all(operations)
  assert.equal((await readImportRecord<{ revision: number }>(path))?.revision, 16)
  await writeFile(path, 'invalid-json', { mode: 0o600 })
  await assert.rejects(readImportRecord(path), SyntaxError)
  await saveImportRecord(path, { revision: 17 })
  assert.deepEqual(await readImportRecord(path), { revision: 17 })
})

caseTest('iCode approval retains the complete ACP tool input on its original request when the display title is truncated', {
  category: 'unit', reason: 'A real owned stdio subprocess emits ACP approval fields; no native model is called. The request keeps its complete command and RPC/tool identities, and cannot be answered through another request.',
}, async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'approval-payload-'))), sessionId = randomUUID(), entry = join(root, 'engine.cjs'), answered = join(root, 'answered.json')
  const command = '"$ICODE_TEAMS_CLI" business collaboration task write --kind progress.append --input \'{"text":"' + '进展'.repeat(200) + '"}\' --json'
  const toolCall = { toolCallId: 'original-tool-request', title: command.slice(0, 40) + '…', kind: 'execute', rawInput: { command }, _meta: { chrys: { tool_name: 'zsh', tool_kind: 'shell' } } }
  await writeFile(entry, `const fs=require('node:fs');let prompt;const send=v=>process.stdout.write(JSON.stringify(v)+'\\n');require('node:readline').createInterface({input:process.stdin}).on('line',line=>{const q=JSON.parse(line);if(!q.method){fs.writeFileSync(${JSON.stringify(answered)},JSON.stringify(q));send({jsonrpc:'2.0',id:prompt,result:{}});return}let result={};if(q.method==='initialize')result={protocolVersion:1,agentInfo:{version:'0.29.2'}};if(q.method==='session/new')result={sessionId:${JSON.stringify(sessionId)}};if(q.method==='session/prompt'){prompt=q.id;send({jsonrpc:'2.0',id:'approval-rpc',method:'session/request_permission',params:{sessionId:${JSON.stringify(sessionId)},toolCall:${JSON.stringify(toolCall)},options:[{optionId:'allow',name:'Allow once',kind:'allow_once'}]}});return}send({jsonrpc:'2.0',id:q.id,result})})`)
  const native = new ChrysNativeSessions({ entry: process.execPath, args: [entry], version: '0.29.2', environment: {}, processCwd: root })
  t.after(async () => { await native.dispose(); await rm(root, { recursive: true, force: true }) })
  await native.call({ action: 'native.create', cwd: root })
  await native.call({ action: 'native.send', sessionId, message: 'request a controlled command' })
  let request: import('@icode-teams/plugin-sdk/foundation/agent-runtime/native-session').SessionRequest | undefined
  const deadline = Date.now() + 3000
  while (!request && Date.now() < deadline) { const state = await native.call({ action: 'native.read', sessionId }) as import('@icode-teams/plugin-sdk/foundation/agent-runtime/native-session').SessionSnapshot; request = state.requests[0]; if (!request) await new Promise(resolve => setTimeout(resolve, 10)) }
  assert.ok(request)
  assert.equal(request.title.endsWith('…'), true)
  assert.deepEqual(request.toolCall, { id: toolCall.toolCallId, kind: 'execute', name: 'zsh', rawInput: { command } })
  assert.equal(request.id, JSON.stringify('approval-rpc'))
  await assert.rejects(native.call({ action: 'native.respond', sessionId, requestId: 'another-request', response: { decision: 'allow' } }), /expired/)
  await native.call({ action: 'native.respond', sessionId, requestId: request.id, response: { decision: 'allow' } })
  while (Date.now() < deadline) { try { const result = JSON.parse(await readFile(answered, 'utf8')); assert.equal(result.id, 'approval-rpc'); assert.equal(result.result.outcome.optionId, 'allow'); return } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; await new Promise(resolve => setTimeout(resolve, 10)) } }
  assert.fail('Original approval response did not reach its owned stdio peer')
})

caseTest('background native restore skips history display and completes only from the current saved preparation turn', {
  category: 'unit', reason: 'A real stdio fixture replays history beyond the UI budget and rejects full-history RPCs; the background connection must declare its scope and use the durable current-turn reader.',
}, async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'background-native-'))), sessionId = randomUUID(), entry = join(root, 'engine.cjs'), calls = join(root, 'calls'), path = join(root, 'session.json')
  const saved = { meta: { schema_version: 1, kind: 'chat', session_id: sessionId, primary_cwd: root }, state: { messages: [{ type: 'message', role: 'user', contents: [{ type: 'text', text: 'Current prompt' }] }, { type: 'message', role: 'assistant', contents: [{ type: 'text', text: 'Saved current reply' }] }], compressed_msgs: [], turn_counter: 4 }, session_checkpoint_id: 'saved-current' }
  await writeFile(entry, `const fs=require('node:fs');require('node:readline').createInterface({input:process.stdin}).on('line',line=>{const q=JSON.parse(line);fs.appendFileSync(${JSON.stringify(calls)},q.method+'\\n');let result;if(q.method==='initialize')result={protocolVersion:1,agentInfo:{version:'0.29.2'}};else if(q.method==='session/list')result={sessions:[{sessionId:${JSON.stringify(sessionId)},cwd:${JSON.stringify(root)}}]};else if(q.method==='session/load'){process.stdout.write(JSON.stringify({jsonrpc:'2.0',method:'session/update',params:{sessionId:${JSON.stringify(sessionId)},update:{sessionUpdate:'user_message_chunk',content:{type:'text',text:'old'.repeat(700001)}}}})+'\\n');result={}}else if(q.method==='session/prompt'){fs.writeFileSync(${JSON.stringify(path)},${JSON.stringify(JSON.stringify(saved))},{mode:0o600});result={}}process.stdout.write(JSON.stringify({jsonrpc:'2.0',id:q.id,...(result?{result}:{error:{code:-32601,message:'Full history is not a background view'}})})+'\\n')})`)
  const connection = new ChrysNativeSessions({ entry: process.execPath, args: [entry], version: '0.29.2', environment: {}, processCwd: root, historyView: 'current-preparation', preparationHistory: (id, cwd, prompt) => savedPreparationHistory(path, id, cwd, prompt) })
  try {
    const restored = await connection.call({ action: 'native.resume', sessionId, cwd: root })
    assert.equal(restored.itemsScope, 'current-preparation'); assert.deepEqual(restored.items, [])
    await connection.call({ action: 'native.send', sessionId, message: 'Current prompt' })
    let observed: any
    for (let i = 0; i < 200; i++) { observed = await connection.call({ action: 'native.read', sessionId }); if (observed.session.status !== 'active') break; await new Promise(r => setTimeout(r, 10)) }
    assert.equal(observed.session.status, 'idle'); assert.equal(observed.itemsScope, 'current-preparation')
    assert.deepEqual(observed.items.map((item: any) => item.text), ['Current prompt', 'Saved current reply'])
    assert.deepEqual((await readFile(calls, 'utf8')).trim().split('\n'), ['initialize', 'session/list', 'session/load', 'session/prompt'])
  } finally { await connection.dispose(); await rm(root, { recursive: true, force: true }) }
})

caseTest('background preparation observes a durable new turn after large inherited history without a full transcript', {
  category: 'unit', reason: 'Real bounded state reading preserves a multi-megabyte source while selecting only the saved current prompt/reply, and refuses an absent or different prompt.',
}, async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'preparation-tail-'))), sessionId = randomUUID(), path = join(root, 'session.json')
  const message = (role: string, text: string) => ({ type: 'message', role, contents: [{ type: 'text', text }] })
  const envelope = { meta: { schema_version: 1, kind: 'chat', session_id: sessionId, primary_cwd: root }, state: { messages: [message('user', 'Inherited text'.repeat(400000)), message('assistant', 'Historical reply'), message('user', 'Current preparation 🙂'), message('assistant', 'Saved preparation reply')], compressed_msgs: [], turn_counter: 4 }, session_checkpoint_id: 'after-new-turn' }
  try {
    await writeFile(path, JSON.stringify(envelope), { mode: 0o600 })
    const before = createHash('sha256').update(await readFile(path)).digest('hex')
    assert.deepEqual((await savedPreparationHistory(path, sessionId, root, 'Current preparation 🙂')).map(item => [item.kind, item.text]), [['user', 'Current preparation 🙂'], ['assistant', 'Saved preparation reply']])
    await assert.rejects(savedPreparationHistory(path, sessionId, root, 'Historical prompt'), /not durably saved/)
    await assert.rejects(savedPreparationHistory(path, sessionId, join(root, 'wrong'), 'Current preparation 🙂'), /workspace changed/)
    await assert.rejects(savedPreparationHistory(path, randomUUID(), root, 'Current preparation 🙂'))
    assert.equal(createHash('sha256').update(await readFile(path)).digest('hex'), before)
  } finally { await rm(root, { recursive: true, force: true }) }
})

caseTest('import provenance is private, bounded, tied to the new native identity and never ignored when damaged', {
  category: 'unit', reason: 'Real sidecar files exercise the public reader used by report consumers, including absent regular sessions and missing imported markers. No model or Task authorization is simulated.',
}, async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'import-provenance-'))), sessionId = randomUUID(), path = join(root, sessionImportProvenanceFile)
  const marker: SessionImportProvenance = {
    contractVersion: 1, kind: 'icode-session-import', nativeSessionId: sessionId,
    source: { snapshotId: 'fixed', streamId: 'source-stream', contributorId: 'source-user', deviceId: 'source-device' },
    snapshot: { format: 'icode-session-json', schemaVersion: 1, sessionId: randomUUID(), checkpoint: 'checkpoint', sha256: 'a'.repeat(64), bytes: 100, turnCounter: 3, completeness: 'saved-native-state', history: 'current-saved-branch' },
    recipient: { subject: 'recipient', deviceId: 'recipient-device', serviceBindingId: 'sha256:' + 'b'.repeat(64) },
    inherited: { turnCounter: 3, usage: { totalTokens: 100, inputTokens: 80, outputTokens: 20, cacheHitTokens: null }, trajectory: { turnCount: 1, maxTurnNumber: 3, maxStartedSequence: 6, eventsCopied: false } },
  }
  try {
    assert.equal(await readSessionImportProvenance(root, sessionId), undefined)
    await saveImportRecord(path, marker); assert.deepEqual(await readSessionImportProvenance(root, sessionId), marker)
    await assert.rejects(readSessionImportProvenance(root, randomUUID()), /identity/)
    assert.throws(() => checkedSessionImportProvenance({ ...marker, apiKey: 'forbidden' }, sessionId), /fields/)
    assert.throws(() => checkedSessionImportProvenance({ ...marker, inherited: { ...marker.inherited, usage: { ...marker.inherited.usage, totalTokens: -1 } } }, sessionId), /baseline/)
    await writeFile(path, 'null'); await assert.rejects(readSessionImportProvenance(root, sessionId), /receipt object/)
    await saveImportRecord(path, marker)
    if (process.platform !== 'win32' && process.getuid?.() !== 0) { await chmod(path, 0o644); await assert.rejects(readSessionImportProvenance(root, sessionId), /private/) }
    await chmod(path, 0o600); await writeFile(path, JSON.stringify(marker) + ' '.repeat(16384)); await assert.rejects(readSessionImportProvenance(root, sessionId), /private/)
    await rm(path); await saveImportRecord(join(root, 'other.json'), marker)
    await symlink(process.platform === 'win32' ? root : join(root, 'other.json'), path, process.platform === 'win32' ? 'junction' : 'file')
    await assert.rejects(readSessionImportProvenance(root, sessionId)); await rm(path)
    await saveImportRecord(join(root, 'teams-import.json'), { contractVersion: 1, sessionId })
    await assert.rejects(readSessionImportProvenance(root, sessionId), /provenance is missing/)
  } finally { await rm(root, { recursive: true, force: true }) }
})

caseTest('import baselines use native numeric defaults and reject malformed inherited usage or turn registries', {
  category: 'unit', reason: 'The production bounded importer extracts inherited accounting without reading message bodies into memory; invalid present fields cannot become zero baselines.',
}, async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'import-baseline-'))), target = join(root, 'receiver'), sessionId = randomUUID()
  await mkdir(target, { mode: 0o700 })
  const state = { messages: [], compressed_msgs: [], turn_counter: 3 }
  const envelope = { meta: { schema_version: 1, kind: 'chat', app_version: '0.29.2', session_id: sessionId, primary_cwd: '/source', working_dirs: ['/source'] }, state, session_checkpoint_id: 'checkpoint' }
  let counter = 0
  const stage = async (next: Record<string, unknown>, version = '0.29.2') => {
    const path = join(root, `source-${counter++}.json`), raw = JSON.stringify({ ...envelope, meta: { ...envelope.meta, app_version: version }, state: next })
    await writeFile(path, raw, { mode: 0o600 })
    const plan: SessionImportPlan = { snapshot: { path, metadata: { format: 'icode-session-json', schemaVersion: 1, sessionId, checkpoint: 'checkpoint', sha256: createHash('sha256').update(raw).digest('hex'), bytes: Buffer.byteLength(raw), turnCounter: 3, completeness: 'saved-native-state', history: 'current-saved-branch' } }, source: { snapshotId: 'fixed', streamId: 'stream', contributorId: 'source-user', deviceId: 'source-device', cwd: '/source' }, mapping: [{ sourceRoot: '/source', targetRoot: target }], configuration: { role: 'Receiver', model: 'receiver' } }
    const result = await stageImportSnapshot(plan, randomUUID(), path + '.prepared')
    return { ...result, staged: JSON.parse(await readFile(path + '.prepared', 'utf8')) }
  }
  try {
    assert.deepEqual((await stage(state)).inherited, { turnCounter: 3, usage: { totalTokens: 0, inputTokens: 0, outputTokens: 0, cacheHitTokens: null }, trajectory: { turnCount: 0, maxTurnNumber: 0, maxStartedSequence: null, eventsCopied: false } })
    for (const invalid of [{ total_session_tokens: -1 }, { total_session_input_tokens: {} }, { total_session_cache_hit_tokens: '100' }, { chrys_trajectory: { turns: { 3: { turn_id: 'turn' } } } }, { chrys_trajectory: { turns: { 4: { turn_id: 'turn', started_sequence: 2 } } } }]) await assert.rejects(stage({ ...state, ...invalid }), /invalid inherited/)
    const inherited = (await stage({ ...state, total_session_tokens: 100, total_session_input_tokens: 80, total_session_output_tokens: 20, total_session_cache_hit_tokens: 50, chrys_trajectory: { turns: { 3: { turn_id: 'turn', started_sequence: 6 } } } })).inherited
    assert.deepEqual(inherited, { turnCounter: 3, usage: { totalTokens: 100, inputTokens: 80, outputTokens: 20, cacheHitTokens: 50 }, trajectory: { turnCount: 1, maxTurnNumber: 3, maxStartedSequence: 6, eventsCopied: false } })
    const log = [{ turn_number: 1, turn_id: 'turn-one', opening_item_id: 'opening-one' }, { turn_number: 3, turn_id: 'turn-three', opening_item_id: 'opening-three' }]
    const current = await stage({ ...state, chrys_trajectory: { turn_log: log } }, '0.38.0')
    assert.deepEqual(current.staged.state.chrys_trajectory.turn_log, log)
    assert.equal(Object.hasOwn(current.staged.state.chrys_trajectory.turn_log[0], 'started_sequence'), false)
    assert.deepEqual(current.inherited.trajectory, { turnCount: 2, maxTurnNumber: 3, maxStartedSequence: null, eventsCopied: false })
    for (const invalid of [null, -1, 1.5, true, '1', {}, []]) await assert.rejects(stage({ ...state, chrys_trajectory: { turn_log: [{ ...log[0], started_sequence: invalid }] } }, '0.38.0'), /invalid inherited native trajectory: started_sequence/)
    await assert.rejects(stage({ ...state, chrys_trajectory: { turn_log: [{ ...log[0], turn_number: 4 }] } }, '0.38.0'), /turn_number exceeds saved turn_counter/)
    assert.equal((await stage(state, '0.38.1')).liveMessages, 0)
  } finally { await rm(root, { recursive: true, force: true }) }
})

caseTest('import terminal preflight accepts a full-state verifier without reading the bounded UI transcript', {
  category: 'unit', reason: 'A real stdio inventory fixture refuses history reads; the exact-session opener must call the supplied full-state verifier before a deliberately blocked terminal port. No native window is opened.',
}, async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'import-terminal-verify-'))), entry = join(root, process.platform==='win32'?'icode.exe':'icode'), log = join(root, 'calls'), sessionId = randomUUID()
  await writeNativeExecutable(entry, `#!${process.execPath}
if(process.argv.includes('--help')){process.stdout.write('--session --agent --model --workdir\\n');process.exit(0)}require('node:readline').createInterface({input:process.stdin}).on('line',line=>{const q=JSON.parse(line);require('node:fs').appendFileSync(${JSON.stringify(log)},q.method+'\\n');const result=q.method==='initialize'?{protocolVersion:1,agentInfo:{version:'0.29.2'}}:q.method==='session/list'?{sessions:[{sessionId:${JSON.stringify(sessionId)},cwd:${JSON.stringify(root)}}]}:undefined;process.stdout.write(JSON.stringify({jsonrpc:'2.0',id:q.id,...(result?{result}:{error:{code:-32601,message:'UI transcript reads are forbidden in this preflight'}})})+'\\n')})`)
  const installation: ChrysInstallation = { entry, target: entry, version: '0.29.2', method: 'external', owner: 'test', environment: {}, paths: { sessionRoot: { path: root, confidence: 'verified' } } }
  let verified = 0, attempted = 0
  try {
    await assert.rejects(resumeChrysTerminal(join(root, 'terminal-data'), installation, { sessionId, cwd: root }, undefined, undefined, {
      validate: async () => { verified++ },
      start: async () => { attempted++; throw new Error('controlled terminal port is closed') },
    }), /controlled terminal port is closed/)
    assert.equal(verified, 1); assert.equal(attempted, 1)
    assert.deepEqual((await readFile(log, 'utf8')).trim().split('\n'), ['initialize', 'session/list'])
  } finally { await rm(root, { recursive: true, force: true }) }
})

caseTest('native import probe accepts iCode tuple and legacy settings returns', {
  category: 'unit', reason: 'Executes the production Python probe with isolated iCode modules that expose both runtime return shapes and require the resulting settings at session load.',
}, async t => {
  const cwd = await realpath(await mkdtemp(join(tmpdir(), 'icode-import-runtime-')))
  t.after(() => rm(cwd, { recursive: true, force: true }))
  const file = join(cwd, 'session.json')
  const state = { messages: [{ content: 'imported history', role: 'user' }], compressed_msgs: [], turn_counter: 2 }
  await writeFile(file, JSON.stringify({ state }))
  const fixture = String.raw`
import json, sys
from types import ModuleType, SimpleNamespace as NS
from unittest.mock import patch

# The subprocess supervisor is covered by the separate ownership test.
patch('subprocess.Popen').start()
for name in ('chrys', 'chrys.app.cli.acp', 'chrys.app.acp.session_manager',
             'chrys.foundation.config.spec', 'chrys.service.approval.policy',
             'chrys.service.state.serializers', 'chrys.service.session'):
    module = ModuleType(name)
    module.__path__ = []
    sys.modules[name] = module
request = json.loads(sys.argv[1])
sys.modules['chrys'].__version__ = request['expectedVersion']
sys.modules['chrys.foundation.config.spec'].Source = NS(CLI='cli')
sys.modules['chrys.service.approval.policy'].ApprovalMode = NS(MANUAL='manual')
serializers = sys.modules['chrys.service.state.serializers']
serializers.deserialize_state = lambda value: value
serializers.serialize_message = lambda value: value
serializers.serialize_compressed_block = lambda value: value

overlaid_settings = object()
class Settings:
    def overlay(self, source, *, model_profile, model_profile_override):
        assert source == 'cli'
        assert model_profile == model_profile_override == request['model']
        return overlaid_settings

def prepare_runtime():
    settings = Settings()
    if request['expectedVersion'] == '0.37.0':
        return settings, ['fixture warning']
    return settings

class Tracker:
    def capture_baseline(self, turn):
        assert turn == 2
        self.captured = True

    def serialize(self):
        return {} if self.captured else None

class Manager:
    def __init__(self, *, loaded_settings, profile_name, approval_mode, process_cwd):
        assert loaded_settings is overlaid_settings
        assert profile_name == request['role'] and approval_mode == 'manual'
        assert process_cwd == request['cwd']

    async def load_session(self, *, cwd, session_id, mcp_servers):
        assert mcp_servers == []
        with open(request['file'], encoding='utf-8') as snapshot:
            backend = NS(history_state=json.load(snapshot)['state'])
        workspace = NS(primary_cwd=cwd, working_dirs=[NS(path=cwd)])
        engine = NS(runtime_details=NS(model=NS(profile_id=request['model'])),
                    current=NS(loaded=NS(bindings=NS(backend=backend))),
                    session=NS(workspace=workspace), lifecycle=NS(_workspace_change_tracker=Tracker()),
                    writer=self)
        session = NS(session_id=session_id, cwd=cwd, profile_name=request['role'], host=NS(engine=engine))
        return NS(reused_existing=False, recovered_from_sidecar=False, session=session)

    async def save_current_session(self, *, raise_on_error):
        return raise_on_error

    async def shutdown(self):
        pass

sys.modules['chrys.app.cli.acp']._prepare_runtime = prepare_runtime
sys.modules['chrys.app.acp.session_manager'].AcpSessionManager = Manager
`
  const python = process.platform === 'win32' ? 'python' : 'python3'
  for (const expectedVersion of ['0.36.0', '0.37.0']) {
    const request = { file, cwd, workingDirs: [cwd], sessionId: randomUUID(), role: 'Code', model: 'receiver', expectedVersion }
    const stdout = await runImportProbe(python, ['-I', '-c', fixture + nativeImportProbe, JSON.stringify(request)], cwd, process.env)
    const evidence = JSON.parse(stdout)
    const historySha256 = createHash('sha256').update(JSON.stringify(state.messages[0]) + '\n').digest('hex')
    assert.equal(evidence.historySha256, historySha256, expectedVersion)
    assert.equal(evidence.sourceHistorySha256, historySha256, expectedVersion)
    assert.equal(evidence.baseline, 'receiver-captured', expectedVersion)
  }
})

caseTest('native import verification bounds output and reaps only its owned subprocess group on cancellation', {
  category: 'unit', reason: 'Actual Node helper processes exercise output overflow, cancellation and descendant cleanup; no installed iCode runtime is required.',
}, async () => {
  if (!['darwin', 'linux', 'win32'].includes(process.platform)) { await assert.rejects(runImportProbe(process.execPath, [], process.cwd(), {}), /Unsupported/); return }
  const root = await realpath(await mkdtemp(join(tmpdir(), 'native-import-probe-'))), proof = join(root, 'pid'), cancel = new AbortController()
  try {
    assert.equal(await runImportProbe(process.execPath, ['-e', 'process.stdout.write("verified")'], root, process.env), 'verified')
    await assert.rejects(runImportProbe(process.execPath, ['-e', 'process.stdout.write("x".repeat(65536));setInterval(()=>{},1000)'], root, process.env), /did not complete/)
    if (process.platform === 'win32') {
      const running = runImportProbe(process.execPath, ['-e', 'setInterval(()=>{},1000)'], root, process.env, cancel.signal)
      const rejected = assert.rejects(running, /did not complete/)
      cancel.abort(); await rejected
      return
    }
    const code = `const {spawn}=require('node:child_process');const child=spawn(process.execPath,['-e','process.on("SIGTERM",()=>{});setInterval(()=>{},1000)'],{stdio:'ignore'});require('node:fs').writeFileSync(${JSON.stringify(proof)},String(child.pid));setInterval(()=>{},1000)`
    const running = runImportProbe(process.execPath, ['-e', code], root, process.env, cancel.signal)
    const rejected = assert.rejects(running, /did not complete/)
    let pid = 0
    for (let i = 0; i < 200; i++) { try { pid = Number(await readFile(proof, 'utf8')); break } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error }; await new Promise(r => setTimeout(r, 10)) }
    assert.ok(pid > 0, 'the owned descendant started before cancellation')
    cancel.abort(); await rejected
    if (process.platform === 'linux') {
      let state = ''
      try {
        const stat = await readFile(`/proc/${pid}/stat`, 'utf8')
        const endOfComm = stat.lastIndexOf(')')
        state = endOfComm >= 0 ? stat.slice(endOfComm + 2).split(' ')[0] ?? '' : ''
      } catch (error) {
        if (!['ENOENT', 'ESRCH'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error
      }
      assert.ok(state === '' || state === 'Z', `expected owned descendant ${pid} to be terminated, got state ${state}`)
    } else {
      let alive = true
      for (let i = 0; i < 100; i++) { try { process.kill(pid, 0) } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error; alive = false; break }; await new Promise(r => setTimeout(r, 10)) }
      assert.equal(alive, false)
    }
  } finally { cancel.abort(); await rm(root, { recursive: true, force: true }) }
})

caseTest('native import probe handles both tuple and direct _prepare_runtime returns and fails on empty tuple', {
  category: 'unit', reason: 'A real Python subprocess executes nativeImportProbe against a minimal fake chrys package to verify iCode 0.37 tuple returns without requiring an installed iCode binary.',
}, async () => {
  const python = process.platform === 'win32' ? 'python' : 'python3'
  const root = await realpath(await mkdtemp(join(tmpdir(), 'native-import-tuple-')))
  const cwd = join(root, 'workspace')
  const pkgRoot = join(root, 'fake_pkg')
  const sessionId = randomUUID()
  const sessionFile = join(root, 'session.json')
  try {
    await mkdir(cwd, { recursive: true })
    await mkdir(join(pkgRoot, 'chrys', 'app', 'cli'), { recursive: true })
    await mkdir(join(pkgRoot, 'chrys', 'app', 'acp'), { recursive: true })
    await mkdir(join(pkgRoot, 'chrys', 'foundation', 'config'), { recursive: true })
    await mkdir(join(pkgRoot, 'chrys', 'service', 'approval'), { recursive: true })
    await mkdir(join(pkgRoot, 'chrys', 'service', 'session'), { recursive: true })
    await mkdir(join(pkgRoot, 'chrys', 'service', 'state'), { recursive: true })
    await writeFile(join(pkgRoot, 'chrys', '__init__.py'), "__version__ = '0.37.0'\n")
    await writeFile(join(pkgRoot, 'chrys', 'app', '__init__.py'), '')
    await writeFile(join(pkgRoot, 'chrys', 'app', 'cli', '__init__.py'), '')
    await writeFile(join(pkgRoot, 'chrys', 'app', 'acp', '__init__.py'), '')
    await writeFile(join(pkgRoot, 'chrys', 'foundation', '__init__.py'), '')
    await writeFile(join(pkgRoot, 'chrys', 'foundation', 'config', '__init__.py'), '')
    await writeFile(join(pkgRoot, 'chrys', 'service', '__init__.py'), '')
    await writeFile(join(pkgRoot, 'chrys', 'service', 'approval', '__init__.py'), '')
    await writeFile(join(pkgRoot, 'chrys', 'service', 'session', '__init__.py'), '')
    await writeFile(join(pkgRoot, 'chrys', 'service', 'state', '__init__.py'), '')
    await writeFile(join(pkgRoot, 'chrys', 'foundation', 'config', 'spec.py'), "class Source:\n    CLI = 'cli'\n")
    await writeFile(join(pkgRoot, 'chrys', 'service', 'approval', 'policy.py'), "class ApprovalMode:\n    MANUAL = 'manual'\n")
    await writeFile(join(pkgRoot, 'chrys', 'service', 'state', 'serializers.py'), [
      'def deserialize_state(raw): return raw',
      'def serialize_message(m): return m',
      'def serialize_compressed_block(b): return b',
      '',
    ].join('\n'))
    await writeFile(join(pkgRoot, 'chrys', 'app', 'cli', 'acp.py'), [
      'import os',
      'class LoadedSettings:',
      '    def overlay(self, source, model_profile=None, model_profile_override=None):',
      '        return {"source": source, "model": model_profile_override or model_profile}',
      'def _prepare_runtime():',
      '    mode = os.environ.get("FAKE_PREPARE_MODE", "tuple")',
      '    if mode == "tuple": return (LoadedSettings(), ["warning"])',
      '    if mode == "direct": return LoadedSettings()',
      '    if mode == "empty-tuple": return ()',
      '    raise RuntimeError(f"unknown mode {mode}")',
      '',
    ].join('\n'))
    await writeFile(join(pkgRoot, 'chrys', 'app', 'acp', 'session_manager.py'), [
      'import json, os',
      'from types import SimpleNamespace',
      'class Tracker:',
      '    def capture_baseline(self, turn): self._turn = turn',
      '    def serialize(self): return {"turn": self._turn}',
      'class Writer:',
      '    async def save_current_session(self, raise_on_error=True): return True',
      'class AcpSessionManager:',
      '    def __init__(self, loaded_settings, profile_name, approval_mode, process_cwd):',
      '        self.loaded_settings = loaded_settings',
      '        self.profile_name = profile_name',
      '        self.process_cwd = process_cwd',
      '    async def load_session(self, cwd, session_id, mcp_servers):',
      '        with open(os.environ["FAKE_SESSION_FILE"], encoding="utf-8") as f:',
      '            state = json.load(f)["state"]',
      '        engine = SimpleNamespace(',
      '            runtime_details=SimpleNamespace(model=SimpleNamespace(profile_id=self.loaded_settings["model"])),',
      '            current=SimpleNamespace(loaded=SimpleNamespace(bindings=SimpleNamespace(backend=SimpleNamespace(history_state=state)))),',
      '            session=SimpleNamespace(workspace=SimpleNamespace(primary_cwd=cwd, working_dirs=[SimpleNamespace(path=cwd)])),',
      '            lifecycle=SimpleNamespace(_workspace_change_tracker=Tracker()),',
      '            writer=Writer(),',
      '        )',
      '        session = SimpleNamespace(session_id=session_id, cwd=cwd, profile_name=self.profile_name, host=SimpleNamespace(engine=engine))',
      '        return SimpleNamespace(reused_existing=False, recovered_from_sidecar=False, session=session)',
      '    async def shutdown(self): return None',
      '',
    ].join('\n'))
    await writeFile(sessionFile, JSON.stringify({
      state: { messages: [{ role: 'user', text: 'hello' }], compressed_msgs: [], turn_counter: 1 },
    }), 'utf8')
    const request = JSON.stringify({
      expectedVersion: '0.37.0',
      cwd,
      role: 'Code Agent',
      model: 'test-model',
      sessionId,
      file: sessionFile,
      workingDirs: [cwd],
    })
    const runner = `import sys; sys.path.insert(0, ${JSON.stringify(pkgRoot)}); exec(${JSON.stringify(nativeImportProbe)}, {'__name__': '__main__'})`
    for (const mode of ['tuple', 'direct'] as const) {
      const stdout = await runImportProbe(python, ['-c', runner, request], cwd, {
        ...process.env,
        FAKE_PREPARE_MODE: mode,
        FAKE_SESSION_FILE: sessionFile,
      })
      const parsed = JSON.parse(stdout) as Record<string, unknown>
      assert.equal(parsed.cwd, cwd)
      assert.equal(parsed.role, 'Code Agent')
      assert.equal(parsed.model, 'test-model')
      assert.equal(parsed.baseline, 'receiver-captured')
      assert.equal(parsed.liveMessages, 1)
    }
    await assert.rejects(
      runImportProbe(python, ['-c', runner, request], cwd, {
        ...process.env,
        FAKE_PREPARE_MODE: 'empty-tuple',
        FAKE_SESSION_FILE: sessionFile,
      }),
      /did not complete/,
    )
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('native import preserves full and compressed history while relocating structured multi-repository roots', {
  category: 'unit', reason: 'Real private files exercise bounded schema validation and immutable staging; this is not evidence of a native iCode load.',
}, async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'native-import-copy-'))), source = join(root, 'source'), target = join(root, 'receiver'), output = join(root, 'prepared.json'), sessionId = randomUUID(), newId = randomUUID()
  await mkdir(source, { mode: 0o700 }); await mkdir(target, { mode: 0o700 }); await mkdir(join(target, 'one')); await mkdir(join(target, 'two'))
  const message = (text: string) => ({ type: 'message', role: 'user', contents: [{ type: 'text', text }] })
  const messages = [message('/old/project/one 不能改写原消息 🙂' + '完整文本'.repeat(180000))], compressed = [{ compressed_context_id: 'old', summary_text: 'Summary /old/project', messages: [message('Original compressed request 🙂')], turn_range: [1, 2] }]
  const envelope = { meta: { schema_version: 1, app_version: '0.29.2', session_id: sessionId, kind: 'chat', primary_cwd: '/old/project', working_dirs: ['/old/project', '/old/project/one', '/old/project/two'], agent_profile: 'Author', model_profile_id: 'author-model', service_session_id: 'author-service-secret', agent_profile_fingerprint: 'author-profile', title: 'Saved history' }, state: { compressed_msgs: compressed, messages, turn_counter: 3, chrys_mutations: { files: { '/old/project/one': 'old rollback' } }, chrys_workspace_baseline: { roots: { '/old/project': 'old baseline' } }, agent_profile_switches: [{ to: 'Author' }], context_calibration: { secret: 'author-runtime' }, last_words: 'Preserved inline compacted context', chrys_todos: [{ id: 'todo', content: '/old/project task text' }] }, session_checkpoint_id: 'checkpoint-1' }
  const raw = JSON.stringify(envelope), path = join(source, 'session.json')
  await writeFile(path, raw, { mode: 0o600 })
  const plan: SessionImportPlan = { snapshot: { path, metadata: { format: 'icode-session-json', schemaVersion: 1, sessionId, checkpoint: 'checkpoint-1', sha256: createHash('sha256').update(raw).digest('hex'), bytes: Buffer.byteLength(raw), turnCounter: 3, completeness: 'saved-native-state', history: 'current-saved-branch' } }, source: { snapshotId: 'fixed-snapshot', streamId: 'source-stream', contributorId: 'author', deviceId: 'author-device', cwd: '/old/project' }, mapping: [{ sourceRoot: '/old/project', targetRoot: target }], configuration: { role: 'Recipient', model: 'recipient' } }
  try {
    const prepared = await stageImportSnapshot(plan, newId, output), saved = JSON.parse(await readFile(output, 'utf8'))
    assert.equal(prepared.cwd, target); assert.deepEqual(prepared.workingDirs, [target, join(target, 'one'), join(target, 'two')])
    assert.deepEqual(saved.state.messages, messages); assert.deepEqual(saved.state.compressed_msgs, compressed); assert.equal(saved.state.last_words, envelope.state.last_words); assert.deepEqual(saved.state.chrys_todos, envelope.state.chrys_todos)
    assert.equal(saved.meta.session_id, newId); assert.equal(saved.meta.agent_profile, 'Recipient'); assert.equal(saved.meta.model_profile_id, 'recipient'); assert.equal(saved.meta.service_session_id, undefined); assert.equal(saved.meta.agent_profile_fingerprint, undefined)
    for (const key of ['chrys_mutations', 'chrys_workspace_baseline', 'agent_profile_switches', 'context_calibration']) assert.equal(saved.state[key], undefined)
    assert.equal(await readFile(path, 'utf8'), raw)
    assert.equal(await mappedDirectory('C:\\old\\project\\one', [{ sourceRoot: 'C:\\old\\project', targetRoot: target }]), join(target, 'one'))
    await assert.rejects(mappedDirectory('/old/project/../../escape', plan.mapping), /unsafe-path/)
    await assert.rejects(mappedDirectory('/old/project-elsewhere', plan.mapping), /unsafe-path/)
    await assert.rejects(mappedDirectory('/old/project/one', [...plan.mapping, { sourceRoot: '/old/project/one', targetRoot: target }]), /unambiguous/)
    await symlink(source, join(target, 'linked'), process.platform === 'win32' ? 'junction' : 'dir'); await assert.rejects(mappedDirectory('/old/project/linked', plan.mapping), /unsafe-path/)
    await assert.rejects(stageImportSnapshot({ ...plan, source: { ...plan.source, cwd: '/another/source' } }, newId, output + '.mismatch'), /provenance/)
    await assert.rejects(stageImportSnapshot({ ...plan, snapshot: { ...plan.snapshot, metadata: { ...plan.snapshot.metadata, sha256: '0'.repeat(64) } } }, newId, output + '.corrupt'), /digest/)
    if (process.platform !== 'win32' && process.getuid?.() !== 0) { await chmod(path, 0o644); await assert.rejects(stageImportSnapshot(plan, newId, output + '.public'), /private/) }
  } finally { await rm(root, { recursive: true, force: true }) }
})

caseTest('native import rejects incomplete metadata, unsupported versions, missing attachments and extra configuration before side effects', {
  category: 'unit', reason: 'Pure public-envelope validation and bounded parser failure cases; no native engine or source credentials are used.',
}, async () => {
  const sessionId = randomUUID(), metadata = { format: 'icode-session-json', schemaVersion: 1, sessionId, checkpoint: 'checkpoint', sha256: 'a'.repeat(64), bytes: 100, turnCounter: 1, completeness: 'saved-native-state', history: 'current-saved-branch' }
  const plan = { snapshot: { path: '/private/source/session.json', metadata }, source: { snapshotId: 's', streamId: 'stream', contributorId: 'author', deviceId: 'device', cwd: '/source' }, mapping: [{ sourceRoot: '/source', targetRoot: '/target' }], configuration: { role: 'Receiver', model: 'receiver' } }
  const command = { action: 'session.import.prepare', requestId: 'retry-original', expectedAuthority: { subject: 'recipient', serviceBinding: 'http://service/' }, owner: { adapterId: 'chrys', instanceId: '/icode', environment: 'local' }, plan }
  assert.equal(checkedSessionImportCommand(command).action, command.action)
  for (const changed of [
    { ...command, plan: { ...plan, snapshot: { path: '/x', metadata: { ...metadata, completeness: 'partial' } } } },
    { ...command, plan: { ...plan, snapshot: { path: '/x', metadata: { ...metadata, schemaVersion: 0 } } } },
    { ...command, plan: { ...plan, configuration: { role: 'Receiver', model: 'receiver', approval: 'bypass' } } },
    { ...command, plan: { ...plan, configuration: { role: '../author', model: 'receiver' } } },
    { ...command, plan: { ...plan, snapshot: { path: '/x', metadata: { ...metadata, bytes: 536870913 } } } },
    { ...command, plan: { ...plan, environment: { SECRET: 'source' } } },
  ]) assert.throws(() => checkedSessionImportCommand(changed))
  for (const contents of [[{ type: 'data', uri: 'file:///author/attachment' }], [{ type: 'function_result', outputs: [{ type: 'data', uri: 'https://author/private' }] }]]) {
    const parser = new SessionJson(), raw = JSON.stringify({ meta: { schema_version: 1, session_id: sessionId, kind: 'chat' }, state: { messages: [{ type: 'message', contents }], compressed_msgs: [], turn_counter: 1 }, session_checkpoint_id: 'checkpoint' })
    assert.throws(() => { parser.write(raw); parser.finish(sessionId) }, /external content/)
  }
  const archive = new SessionJson()
  assert.throws(() => archive.write(JSON.stringify({ meta: { schema_version: 1, session_id: sessionId, kind: 'chat' }, state: { messages: [], compressed_msgs: [], turn_counter: 1, last_words_manifest: [{ relative_path: 'compaction/old-record.txt' }] }, session_checkpoint_id: 'checkpoint' })), /archive attachments/)
})

caseTest('native import jobs bind idempotency to recipient account, service, device, business owner and installation', {
  category: 'unit', reason: 'Production generic coordinator and atomic journal with explicit adapter responses; native load evidence is deliberately not simulated.',
}, async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'native-import-job-'))), serviceBinding = 'http://service/', owner = { adapterId: 'chrys', instanceId: '/icode', environment: 'local' as const }
  let subject = 'recipient', deviceId = 'receiver-a'
  const config = { dataDir: root, businessUrl: serviceBinding, device: { nodeId: deviceId } } as any, calls: any[] = []
  const call = async (component: string, input: any) => {
    if (component === 'account-access') return { contractVersion: 1, subject, serviceBindingId: 'sha256:' + createHash('sha256').update(serviceBinding).digest('hex') }
    if (component === 'agent-adapter-icode' && input.action === 'adapter.describe') return { id: 'chrys', toolType: 'icode', name: 'iCode', uiBundleId: 'agent-adapter-icode', nativeSessions: true, actions: [] }
    calls.push(input); return { received: input.command.job.key }
  }
  const coordinator = new SessionImportCoordinator(config, new AgentAdapterRegistry(['agent-adapter-icode'])), instances = [{ owner, name: 'Receiver', selected: true, installation: { id: '/icode' } }] as any
  const command: any = { action: 'session.import.prepare', requestId: 'request', expectedAuthority: { subject, serviceBinding }, owner, plan: { snapshot: { path: '/private/session.json', metadata: { format: 'icode-session-json', schemaVersion: 1, sessionId: randomUUID(), checkpoint: 'c', sha256: 'a'.repeat(64), bytes: 100, turnCounter: 1, completeness: 'saved-native-state', history: 'current-saved-branch' } }, source: { snapshotId: 's', streamId: 'stream', contributorId: 'author', deviceId: 'author-device', cwd: '/source' }, mapping: [{ sourceRoot: '/source', targetRoot: '/receiver' }], configuration: { role: 'Recipient', model: 'recipient' } } }
  try {
    const first = await coordinator.call('team-collaboration', command, instances, call), retry = await coordinator.call('team-collaboration', { ...command, plan: { configuration: command.plan.configuration, mapping: command.plan.mapping, source: command.plan.source, snapshot: command.plan.snapshot } }, instances, call)
    assert.deepEqual(retry, first); assert.equal(calls.length, 2); assert.equal(calls[0].command.job.authority.subject, subject); assert.equal(calls[0].command.job.authority.deviceId, deviceId); assert.equal(calls[0].installation.id, '/icode')
    const before = calls.length
    await assert.rejects(coordinator.call('team-collaboration', { ...command, plan: { ...command.plan, configuration: { role: 'Other', model: 'recipient' } } }, instances, call), /idempotency-conflict/)
    assert.equal(calls.length, before)
    assert.equal(await coordinator.call('session-management', { action: 'session.import.get', requestId: 'request', expectedAuthority: command.expectedAuthority }, instances, call), undefined)
    subject = 'another-recipient'; assert.equal(await coordinator.call('team-collaboration', { action: 'session.import.get', requestId: 'request', expectedAuthority: { subject, serviceBinding } }, instances, call), undefined)
    await assert.rejects(coordinator.call('team-collaboration', command, instances, call), /account or service changed/)
    subject = 'recipient'; config.device.nodeId = deviceId = 'receiver-b'
    assert.equal(await coordinator.call('team-collaboration', { action: 'session.import.get', requestId: 'request', expectedAuthority: command.expectedAuthority }, instances, call), undefined)
    config.device.nodeId = 'receiver-a'; await assert.rejects(coordinator.call('team-collaboration', { action: 'session.import.load', requestId: 'request', expectedAuthority: command.expectedAuthority }, [], call), /installation/)
    assert.equal(importDigest({ b: 2, a: 1 }), importDigest({ a: 1, b: 2 }))
    const receiptFile = join(root, 'session-import-jobs', importDigest(['team-collaboration', { subject, serviceBinding, deviceId: 'receiver-a' }, command.requestId]) + '.json')
    for (const damaged of ['null', 'false', '0', '[]', '""']) {
      await writeFile(receiptFile, damaged)
      await assert.rejects(coordinator.call('team-collaboration', { action: 'session.import.get', requestId: 'request', expectedAuthority: command.expectedAuthority }, instances, call), /receipt object/)
      await assert.rejects(coordinator.call('team-collaboration', command, instances, call), /receipt object/)
      assert.equal(await readFile(receiptFile, 'utf8'), damaged, 'corrupt receipts cannot be replaced or treated as absent')
    }
  } finally { await rm(root, { recursive: true, force: true }) }
})

caseTest('saved native invocation survives restoration and cannot follow a different project, actor or installation', {
  category: 'unit', reason: 'Exercises the real atomic adapter store across reads, concurrent requests, scope changes, missing files and corruption; this is independent of model behavior.',
}, async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'native-invocation-'))), native = { sessionId: randomUUID(), cwd: root }
  const installation: ChrysInstallation = { entry: '/exact/icode', target: '/exact/runtime', version: '0.29.2', method: 'external', owner: 'test', environment: {}, paths: { config: { path: root, confidence: 'verified' }, sessionRoot: { path: root, confidence: 'verified' } } }
  const authority = { subject: 'member', serviceBindingId: 'sha256:' + 'a'.repeat(64) }
  const context = checkedWorkInvocationContext({ contractVersion: 1, componentId: 'team-collaboration', scope: { projectId: 'project', taskId: 'task', nodeId: 'node' }, authority, source: { ...native, owner: { adapterId: 'chrys', instanceId: installation.entry, environment: 'local' } }, locator: { requestId: 'original-request', componentId: 'team-collaboration' } })
  const invocation = (value = context) => ({ ICODE_TEAMS_CLI: '/exact/teams', ICODE_TEAMS_WORK_CONTEXT: JSON.stringify(value.locator), ICODE_TEAMS_INVOCATION_CONTEXT: JSON.stringify(value) })
  try {
    assert.equal(await readSessionInvocation(root, installation, native), undefined)
    const [first, retry] = await Promise.all([bindSessionInvocation(root, installation, native, invocation()), bindSessionInvocation(root, installation, native, invocation())])
    assert.deepEqual(retry, first)
    assert.deepEqual(await readSessionInvocation(root, installation, native), first)
    assert.equal((await readSessionBinding(root,installation,{sessionId:native.sessionId}))?.cwd,native.cwd)
    assert.deepEqual(await bindSessionInvocation(root, installation, native, invocation({ ...context, locator: { ...context.locator, requestId: 'explicit-later-read' } })), first)
    for (const changed of [{ ...context, scope: { ...context.scope, projectId: 'other' } }, { ...context, authority: { ...authority, subject: 'other' } }, { ...context, scope: { ...context.scope, nodeId: 'other' } }]) {
      await assert.rejects(bindSessionInvocation(root, installation, native, invocation(changed)), /original work scope/)
    }
    await assert.rejects(readSessionInvocation(root, { ...installation, target: '/other/runtime' }, native), /identity changed/)
    await assert.rejects(bindSessionInvocation(root, installation, { ...native, cwd: join(root, 'other') }, invocation()), /different native session/)
    assert.equal(checkWorkInvocationAuthority(context, { contractVersion: 1, ...authority }).subject, 'member')
    assert.throws(() => checkWorkInvocationAuthority(context, { contractVersion: 1, ...authority, subject: 'other' }), /account or service changed/)
    assert.throws(() => checkedWorkInvocationContext({ ...context, token: 'must-not-be-stored' }), /fields/)
    const file = join(root, 'session-invocations', createHash('sha256').update(JSON.stringify([root, native.sessionId])).digest('hex') + '.json')
    const bytes = await readFile(file, 'utf8')
    assert.equal(bytes.includes('token'), false)
    await writeFile(file, '{damaged')
    await assert.rejects(readSessionInvocation(root, installation, native), SyntaxError)
    await assert.rejects(bindSessionInvocation(root, installation, native, invocation()), SyntaxError)
    assert.equal(await readFile(file, 'utf8'), '{damaged')
  } finally { await rm(root, { recursive: true, force: true }) }
})

caseTest('restricted native processes start in their explicit workspace or isolated home', { category: 'unit', reason: 'An actual subprocess reports its physical cwd, verifying preparation isolation before ACP session creation rather than relying on logical session.cwd.' }, async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'native-process-cwd-'))), home = join(root, 'home'), workspace = join(root, 'work'), proof = join(root, 'cwd'), engine = join(root, 'engine.cjs')
  await mkdir(home); await mkdir(workspace)
  await writeFile(engine, `const fs=require('node:fs');fs.writeFileSync(${JSON.stringify(proof)},process.cwd());require('node:readline').createInterface({input:process.stdin}).on('line',line=>{const q=JSON.parse(line);const result=q.method==='initialize'?{protocolVersion:1,agentInfo:{version:'0.29.2'}}:{sessionId:'cwd-session',cwd:q.params.cwd};process.stdout.write(JSON.stringify({jsonrpc:'2.0',id:q.id,result})+'\\n')})`)
  try {
    for (const processCwd of [undefined, workspace]) {
      const sessions = new ChrysNativeSessions({ entry: process.execPath, args: [engine], version: '0.29.2', environment: { HOME: home }, environmentMode: 'replace', ...(processCwd ? { processCwd } : {}) })
      try { await sessions.call({ action: 'native.create', cwd: workspace }); assert.equal(await readFile(proof, 'utf8'), processCwd ?? home) } finally { await sessions.dispose() }
    }
  } finally { await rm(root, { recursive: true, force: true }) }
})

caseTest('iCode reports an unanswered initialize before sending a create request', {
  category: 'unit', reason: 'Distinguish an ACP startup timeout from an uncertain session/new outcome using an actual stdio child.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'native-init-timeout-'))
  const entry = join(root, 'engine.cjs'), requests = join(root, 'requests')
  await writeFile(entry, `require('node:readline').createInterface({input:process.stdin}).on('line', line => require('node:fs').appendFileSync(${JSON.stringify(requests)}, JSON.parse(line).method))`)
  const phases: string[] = []
  const sessions = new ChrysNativeSessions({
    measureStartup: async (phase, work) => { phases.push(phase); return work() },
    entry: process.execPath, args: [entry], version: '0.39.0', environment: {}, processCwd: root, requestTimeouts: { initializeMs: 900 },
  })
  try {
    assert.equal(nativeInitializeTimeoutMs, 60_000)
    await assert.rejects(sessions.call({ action: 'native.create', cwd: root }), /initialize.*0\.9 秒.*尚未发送会话请求/)
    assert.equal(await readFile(requests, 'utf8'), 'initialize')
    assert.deepEqual(phases, ['acp.initialize'])
  } finally {
    await sessions.dispose()
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('an unanswered session request keeps the engine-tolerant budget and stops the owned engine', {
  category: 'unit', reason: 'The engine may spend its own 30s MCP connect budget inside session/new (a stalled fixed-context endpoint reproduced 34.4s), so the transport default expired while it was still working and left a create-unknown receipt. An owned fixture that answers initialize and never answers session/new must be terminated, and the failure must name the request and budget instead of only saying the result is unknown.',
}, async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'native-create-timeout-')))
  const entry = join(root, 'engine.cjs'), pidFile = join(root, 'engine.pid')
  await writeFile(entry, `const fs=require('node:fs');fs.writeFileSync(${JSON.stringify(pidFile)},String(process.pid));require('node:readline').createInterface({input:process.stdin}).on('line',line=>{const q=JSON.parse(line);if(q.method==='initialize')process.stdout.write(JSON.stringify({jsonrpc:'2.0',id:q.id,result:{protocolVersion:1,agentInfo:{name:'iCode',version:'0.38.0'}}})+'\\n')})`)
  const phases: string[] = []
  const sessions = new ChrysNativeSessions({
    measureStartup: async (phase, work) => { phases.push(phase); return work() },
    entry: process.execPath, args: [entry], version: '0.38.0', environment: {}, processCwd: root, requestTimeouts: { sessionMs: 300 },
  })
  try {
    assert.ok(nativeSessionTimeoutMs > 30_000, 'the session budget must exceed the engine MCP connect budget')
    assert.ok(nativeInitializeTimeoutMs > 30_000, 'engine start may outlast the transport default')
    await assert.rejects(sessions.call({ action: 'native.create', cwd: root }), (error: Error) => {
      assert.match(error.message, /session\/new/)
      assert.match(error.message, /0\.3 秒/)
      assert.match(error.message, /已终止该引擎/)
      return true
    })
    const pid = Number(await readFile(pidFile, 'utf8'))
    let alive = true
    for (let attempt = 0; attempt < 50 && alive; attempt++) {
      try { process.kill(pid, 0); await new Promise(resolve => setTimeout(resolve, 100)) } catch { alive = false }
    }
    assert.equal(alive, false, 'the engine that never answered must not stay able to finish the session')
    assert.deepEqual(phases, ['acp.initialize', 'acp.session.new'])
  } finally {
    await sessions.dispose()
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('iCode complete export streams long tool output and compressed context from one atomic checkpoint', { category: 'unit', reason: 'Generated schema 1 files test bounded provider behavior and atomic replacement; this is not a native model run.' }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'teams-export-')), sessionId = randomUUID(), service = new ChrysSessionExports()
  const nativeOwner = { adapterId: 'chrys', instanceId: '/fixture/icode', environment: 'local' }
  const folder = join(root, sessionId.replaceAll('-', '').slice(0, 12)), file = join(folder, 'session.json')
  const envelope = (turn: number, checkpoint: string) => JSON.stringify({ meta: { schema_version: 1, session_id: sessionId, kind: 'chat' }, state: { messages: [{ type: 'message', role: 'tool', contents: [{ type: 'function_result', result: '工具结果🙂'.repeat(500000) }] }], compressed_msgs: [{ compressed_context_id: 'compressed-1', summary_text: 'Saved summary', messages: [{ type: 'message', role: 'user', contents: [{ type: 'text', text: 'Original request' }] }], turn_range: [1, 3] }], turn_counter: turn, chrys_trajectory: { turns: { 1: { turn_id: 'saved-turn' } } } }, session_checkpoint_id: checkpoint })
  try {
    await mkdir(folder); const raw = envelope(7, 'checkpoint-first'); await writeFile(file, raw)
    const opened = await service.call('owner', root, { action: 'session.export.open', sessionId, mode: 'full-stream', expectedOwner: nativeOwner, expectedCheckpoint: 'checkpoint-first' }, nativeOwner) as { handle: string }
    assert.deepEqual(await readdir(folder), ['session.json'], 'opening leaves no export alias in the native directory')
    await assert.rejects(service.call('owner', '/must-not-be-opened', { action: 'session.export.open', sessionId, mode: 'full-stream', expectedOwner: nativeOwner }, { ...nativeOwner, instanceId: '/different/icode' }), /source-owner-changed/)
    const first = await service.call('owner', root, { action: 'session.export.read', handle: opened.handle, offset: 0 }) as SessionExportPage
    assert.equal(first.done, false); assert.equal(Buffer.from(first.data, 'base64').length, 262144)
    assert.deepEqual(await service.call('owner', root, { action: 'session.export.read', handle: opened.handle, offset: 0 }), first)
    await assert.rejects(service.call('other-owner', root, { action: 'session.export.read', handle: opened.handle, offset: first.nextOffset }), /another caller/)
    await writeFile(file + '.new', envelope(2, 'checkpoint-rollback')); await rename(file + '.new', file)
    const hash = createHash('sha256').update(Buffer.from(first.data, 'base64')); let page = first, chunks = 1
    while (!page.done) { page = await service.call('owner', root, { action: 'session.export.read', handle: opened.handle, offset: page.nextOffset }) as SessionExportPage; const bytes = Buffer.from(page.data, 'base64'); assert.ok(bytes.length <= 262144); hash.update(bytes); chunks++ }
    assert.ok(chunks > 10); assert.equal(page.metadata?.checkpoint, 'checkpoint-first'); assert.equal(page.metadata?.turnCounter, 7)
    assert.equal(hash.digest('hex'), createHash('sha256').update(raw).digest('hex')); assert.equal(page.metadata?.sha256, createHash('sha256').update(raw).digest('hex'))
    await service.call('owner', root, { action: 'session.export.close', handle: opened.handle })
    const updated = await service.call('owner', root, { action: 'session.export.open', sessionId, mode: 'full-stream', expectedOwner: nativeOwner, expectedCheckpoint: 'checkpoint-rollback' }, nativeOwner) as { handle: string }
    let updatedOffset = 0
    for (;;) {
      const next = await service.call('owner', root, { action: 'session.export.read', handle: updated.handle, offset: updatedOffset }) as SessionExportPage
      if (next.done) { assert.equal(next.metadata?.turnCounter, 2); assert.equal(next.metadata?.sha256, createHash('sha256').update(envelope(2, 'checkpoint-rollback')).digest('hex')); break }
      updatedOffset = next.nextOffset
    }
    await service.call('owner', root, { action: 'session.export.close', handle: updated.handle })
    assert.deepEqual(await readdir(folder), ['session.json'], 'completed exports retain neither temporary names nor another source')
    const after = await service.call('owner', root, { action: 'session.export.open', sessionId, mode: 'full-stream', expectedOwner: nativeOwner, expectedCheckpoint: 'checkpoint-first' }, nativeOwner) as { handle: string }
    await assert.rejects(async () => { let offset = 0; for (;;) { const p = await service.call('owner', root, { action: 'session.export.read', handle: after.handle, offset }) as SessionExportPage; if (p.done) break; offset = p.nextOffset } }, /source-checkpoint-unavailable/)
    await rm(file); await symlink(process.platform === 'win32' ? root : file + '.missing', file, process.platform === 'win32' ? 'junction' : 'file')
    await assert.rejects(service.call('owner', root, { action: 'session.export.open', sessionId, mode: 'full-stream', expectedOwner: nativeOwner }, nativeOwner))
    await assert.rejects(service.call('owner', root, { action: 'session.export.open', sessionId, mode: 'since' }), /unsupported-capability/)
  } finally { await service.close(); await rm(root, { recursive: true, force: true }) }
})

caseTest('prepared baseline EOF must match the fixed import digest and remain bound to its export owner', {
  category: 'unit', reason: 'A real private native-format file enters the production export pool; wrong owners and corrupt expected facts cannot yield a successful EOF. No native import receipt or model evidence is manufactured.',
}, async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'prepared-baseline-pool-'))), file = join(root, 'prepared.snapshot'), service = new ChrysSessionExports()
  const raw = receiverReportNativeFixture.inherited.baseline, document = JSON.parse(raw)
  const metadata: SessionExportMetadata = { format: 'icode-session-json', schemaVersion: 1, sessionId: document.meta.session_id, checkpoint: document.session_checkpoint_id, sha256: createHash('sha256').update(raw).digest('hex'), bytes: Buffer.byteLength(raw), turnCounter: document.state.turn_counter, completeness: 'saved-native-state', history: 'current-saved-branch' }
  try {
    await writeFile(file, raw, { mode: 0o600 })
    const fd = await open(file, 'r'), admitted = await service.admitPrepared('fixed-recipient-owner', fd, metadata, file)
    await assert.rejects(service.call('other-recipient-owner', '', { action: 'session.export.read', handle: admitted.handle, offset: 0 }), /another caller/)
    const page = await service.call('fixed-recipient-owner', '', { action: 'session.export.read', handle: admitted.handle, offset: 0 }) as SessionExportPage
    assert.equal(page.done, true); assert.deepEqual(page.metadata, metadata); assert.equal(Buffer.from(page.data, 'base64').toString('utf8'), raw)
    assert.deepEqual(await service.call('fixed-recipient-owner', '', { action: 'session.export.read', handle: admitted.handle, offset: 0 }), page)
    await service.call('fixed-recipient-owner', '', { action: 'session.export.close', handle: admitted.handle })
    await assert.rejects(fd.stat(), /closed|EBADF/)
    for (const expected of [{ ...metadata, sha256: 'a'.repeat(64) }, { ...metadata, turnCounter: metadata.turnCounter + 1 }]) {
      const damaged = await service.admitPrepared('fixed-recipient-owner', await open(file, 'r'), expected, file)
      await assert.rejects(service.call('fixed-recipient-owner', '', { action: 'session.export.read', handle: damaged.handle, offset: 0 }), /prepared native baseline differs/)
      assert.deepEqual(await service.call('fixed-recipient-owner', '', { action: 'session.export.close', handle: damaged.handle }), { closed: true })
    }
  } finally { await service.close(); await rm(root, { recursive: true, force: true }) }
})

caseTest('prepared baselines share the bounded export pool and contract rejects device or private-path substitution', {
  category: 'unit', reason: 'Concurrent private fd admissions exercise the real four-handle quota and shutdown; closed public schemas prevent caller-selected paths and Core-device/queue-instance confusion.',
}, async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'prepared-baseline-quota-'))), file = join(root, 'prepared.snapshot'), service = new ChrysSessionExports()
  const raw = receiverReportNativeFixture.continued.baseline, document = JSON.parse(raw)
  const metadata: SessionExportMetadata = { format: 'icode-session-json', schemaVersion: 1, sessionId: document.meta.session_id, checkpoint: document.session_checkpoint_id, sha256: createHash('sha256').update(raw).digest('hex'), bytes: Buffer.byteLength(raw), turnCounter: document.state.turn_counter, completeness: 'saved-native-state', history: 'current-saved-branch' }
  const files: Awaited<ReturnType<typeof open>>[] = []
  try {
    await writeFile(file, raw, { mode: 0o600 })
    for (let i = 0; i < 5; i++) files.push(await open(file, 'r'))
    const admissions = await Promise.allSettled(files.map(fd => service.admitPrepared('recipient', fd, metadata, file)))
    assert.equal(admissions.filter(value => value.status === 'fulfilled').length, 4)
    assert.equal(admissions.filter(value => value.status === 'rejected' && /capacity-exceeded/.test(String(value.reason))).length, 1)
    await service.close()
    for (let i = 0; i < files.length; i++) {
      if (admissions[i]!.status === 'fulfilled') await assert.rejects(files[i]!.stat(), /closed|EBADF/)
      else await files[i]!.close()
    }
    const after = await open(file, 'r')
    try { await assert.rejects(service.admitPrepared('recipient', after, metadata, file), /stopping/) } finally { await after.close() }
    const identity = { contractVersion: 1 as const, subject: 'receiver', serviceBindingId: `sha256:${'a'.repeat(64)}` }, owner = { adapterId: 'chrys', instanceId: '/fixture/icode', environment: 'local' as const }
    const command = checkedSessionImportBaselineCommand({ action: 'session.import.baseline.open', nativeSessionId: metadata.sessionId, owner, expectedIdentity: identity })
    assert.equal(command.action, 'session.import.baseline.open')
    assert.throws(() => checkedSessionImportBaselineCommand({ ...command, path: '/private/other.snapshot' }), /baseline contract/)
    assert.throws(() => checkedSessionImportBaselineCommand({ action: 'session.import.baseline.read', handle: randomUUID(), offset: -1, expectedIdentity: identity }), /baseline contract/)
    if (command.action !== 'session.import.baseline.open') throw new Error('Expected baseline open fixture')
    const snapshot = receiverReportNativeFixture.continued.snapshot
    const provenance: SessionImportProvenance = { contractVersion: 1, kind: 'icode-session-import', nativeSessionId: metadata.sessionId, source: { ...receiverReportNativeFixture.continued.sourceIdentity }, snapshot: { ...snapshot }, recipient: { subject: identity.subject, serviceBindingId: identity.serviceBindingId, deviceId: 'core-device' }, inherited: { turnCounter: metadata.turnCounter, usage: { totalTokens: 0, inputTokens: 0, outputTokens: 0, cacheHitTokens: null }, trajectory: { turnCount: 0, maxTurnNumber: 0, maxStartedSequence: 0, eventsCopied: false } } }
    const result = { contractVersion: 1, kind: 'session-import-baseline', handle: randomUUID(), owner, nativeSessionId: metadata.sessionId, recipient: provenance.recipient, provenance, provenanceSha256: 'b'.repeat(64), expected: { sha256: metadata.sha256, bytes: metadata.bytes }, maxChunkBytes: 262144 }
    assert.equal(checkedSessionImportBaselineOpenResult(result, command, 'core-device').recipient.deviceId, 'core-device')
    assert.throws(() => checkedSessionImportBaselineOpenResult(result, command, 'queue-instance'), /baseline contract/)
    assert.throws(() => checkedSessionImportBaselineOpenResult({ ...result, baselinePath: file }, command, 'core-device'), /baseline contract/)
  } finally { await service.close(); await Promise.all(files.map(fd => fd.close())); await rm(root, { recursive: true, force: true }) }
})

caseTest('baseline coordinator fixes full recipient authority and installation while streaming and cleans up after logout', {
  category: 'unit', reason: 'The production coordinator and export pool stream a generated private native-format snapshot through controlled adapter admission. This covers routing and EOF, not a real imported-job or model execution.',
}, async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'baseline-routing-'))), file = join(root, 'prepared.snapshot'), pool = new ChrysSessionExports()
  const config = { dataDir: root, businessUrl: 'https://service.test/tenant-one', device: { nodeId: 'core-device', bind: async () => ({}) } }
  const serviceBinding = new URL(config.businessUrl).href, expectedIdentity = { contractVersion: 1 as const, subject: 'receiver', serviceBindingId: 'sha256:' + createHash('sha256').update(serviceBinding).digest('hex') }
  let subject = expectedIdentity.subject, loggedOut = false, corruptOpen = false, changeAfterRead = false, described = 0, reads = 0, identityReads = 0
  const owner = { adapterId: 'chrys', instanceId: '/isolated/icode', environment: 'local' as const }, authority = { subject, serviceBinding, deviceId: 'core-device' }
  const document = JSON.parse(receiverReportNativeFixture.continued.baseline), nativeSessionId = document.meta.session_id
  document.session_checkpoint_id = nativeSessionId; document.state.messages[0].contents[0].text += 'x'.repeat(300_000)
  const raw = JSON.stringify(document), metadata: SessionExportMetadata = { format: 'icode-session-json', schemaVersion: 1, sessionId: nativeSessionId, checkpoint: nativeSessionId, sha256: createHash('sha256').update(raw).digest('hex'), bytes: Buffer.byteLength(raw), turnCounter: document.state.turn_counter, completeness: 'saved-native-state', history: 'current-saved-branch' }
  const provenance: SessionImportProvenance = { contractVersion: 1, kind: 'icode-session-import', nativeSessionId, source: { ...receiverReportNativeFixture.continued.sourceIdentity }, snapshot: { ...receiverReportNativeFixture.continued.snapshot }, recipient: { subject: expectedIdentity.subject, serviceBindingId: expectedIdentity.serviceBindingId, deviceId: 'core-device' }, inherited: { turnCounter: metadata.turnCounter, usage: { totalTokens: 0, inputTokens: 0, outputTokens: 0, cacheHitTokens: null }, trajectory: { turnCount: 0, maxTurnNumber: 0, maxStartedSequence: 0, eventsCopied: false } } }
  await writeFile(file, raw, { mode: 0o600 })
  const descriptors: Awaited<ReturnType<typeof open>>[] = []
  const call = async (component: string, input: any): Promise<any> => {
    if (component === 'account-access') { identityReads++; if (loggedOut) throw new Error('recipient logged out'); return { ...expectedIdentity, subject, serviceBindingId: 'sha256:' + createHash('sha256').update(new URL(config.businessUrl).href).digest('hex') } }
    if (input.action === 'adapter.describe') { described++; return { id: 'chrys', name: 'iCode', uiBundleId: component, actions: [] } }
    assert.equal(component, 'agent-adapter-icode'); assert.deepEqual(input.command.authority, authority); assert.deepEqual(input.command.owner, owner)
    const exportOwner = sessionImportBaselineExportOwner(input.command.authority, input.command.owner)
    if (input.command.action === 'session.import.baseline.open') {
      const fd = await open(file, 'r'); descriptors.push(fd)
      const opened = await pool.admitPrepared(exportOwner, fd, metadata, file)
      return { contractVersion: 1, kind: 'session-import-baseline', handle: opened.handle, nativeSessionId, owner, recipient: corruptOpen ? { ...provenance.recipient, deviceId: 'queue-instance' } : provenance.recipient, provenance, provenanceSha256: importDigest(provenance), expected: { sha256: metadata.sha256, bytes: metadata.bytes }, maxChunkBytes: opened.maxChunkBytes }
    }
    if (input.command.action === 'session.import.baseline.read') { reads++; const page = await pool.call(exportOwner, '', { action: 'session.export.read', handle: input.command.handle, offset: input.command.offset }); if (changeAfterRead) subject = 'other-recipient'; return page }
    if (input.command.action === 'session.import.baseline.close') return pool.call(exportOwner, '', { action: 'session.export.close', handle: input.command.handle })
    assert.fail('Unexpected peer command')
  }
  const coordinator = new SessionImportBaselineCoordinator(config, new AgentAdapterRegistry(['agent-adapter-icode'])), instances = [{ owner, selected: true, installation: { id: owner.instanceId }, name: 'iCode' }] as any
  t.after(async () => { await coordinator.close(); await pool.close(); await rm(root, { recursive: true, force: true }) })
  const opening = { action: 'session.import.baseline.open' as const, nativeSessionId, owner, expectedIdentity }
  await assert.rejects(coordinator.call('team-collaboration', opening, instances, call), /session-management/)
  await assert.rejects(coordinator.call('data-platform', opening, instances, call), /session-management/)
  await assert.rejects(coordinator.call('session-management', opening, [], call), /selected/)
  const opened = await coordinator.call('session-management', opening, instances, call) as any
  assert.equal('metadata' in opened, false)
  const first = await coordinator.call('session-management', { action: 'session.import.baseline.read', handle: opened.handle, offset: 0, expectedIdentity }, [], call) as SessionExportPage
  assert.equal(first.done, false); assert.equal(first.metadata, undefined)
  const last = await coordinator.call('session-management', { action: 'session.import.baseline.read', handle: opened.handle, offset: first.nextOffset, expectedIdentity }, [], call) as SessionExportPage
  assert.equal(last.done, true); assert.deepEqual(last.metadata, metadata)
  assert.equal(Buffer.concat([Buffer.from(first.data, 'base64'), Buffer.from(last.data, 'base64')]).toString(), raw)
  assert.equal(described, 1, 'pages never re-probe or enumerate other adapters')
  subject = 'other-recipient'; await assert.rejects(coordinator.call('session-management', { action: 'session.import.baseline.read', handle: opened.handle, offset: 0, expectedIdentity }, [], call), /recipient changed/)
  subject = expectedIdentity.subject; config.device.nodeId = 'other-core'; await assert.rejects(coordinator.call('session-management', { action: 'session.import.baseline.read', handle: opened.handle, offset: 0, expectedIdentity }, [], call), /unavailable for this recipient/)
  config.device.nodeId = 'core-device'; config.businessUrl = 'https://service.test/other-tenant'; await assert.rejects(coordinator.call('session-management', { action: 'session.import.baseline.read', handle: opened.handle, offset: 0, expectedIdentity }, [], call), /recipient changed/)
  config.businessUrl = serviceBinding; assert.equal(reads, 2)
  const close = { action: 'session.import.baseline.close' as const, handle: opened.handle, expectedIdentity }
  await assert.rejects(coordinator.call('session-management', { ...close, expectedIdentity: { ...expectedIdentity, subject: 'other-recipient' } }, [], call), /another original recipient/)
  loggedOut = true; const beforeClose = identityReads
  assert.deepEqual(await coordinator.call('session-management', close, [], call), { closed: true }); assert.equal(identityReads, beforeClose)
  await assert.rejects(descriptors[0]!.stat(), /closed|EBADF/)
  loggedOut = false; corruptOpen = true
  await assert.rejects(coordinator.call('session-management', opening, instances, call), /baseline contract/)
  await assert.rejects(descriptors[1]!.stat(), /closed|EBADF/)
  corruptOpen = false
  const changing = await coordinator.call('session-management', opening, instances, call) as any
  changeAfterRead = true
  await assert.rejects(coordinator.call('session-management', { action: 'session.import.baseline.read', handle: changing.handle, offset: 0, expectedIdentity }, [], call), /changed during reading/)
  assert.deepEqual(await coordinator.call('session-management', { ...close, handle: changing.handle }, [], call), { closed: true })
  await assert.rejects(descriptors[2]!.stat(), /closed|EBADF/)
  subject = expectedIdentity.subject; changeAfterRead = false
  for (const phase of ['open', 'read'] as const) {
    const stopping = new SessionImportBaselineCoordinator(config, new AgentAdapterRegistry(['agent-adapter-icode']))
    let unblock!: () => void, entered!: () => void, pendingHandle = ''
    const blocked = new Promise<void>(resolve => { unblock = resolve }), waiting = new Promise<void>(resolve => { entered = resolve })
    const delayedCall = async (component: string, input: any) => {
      const result = await call(component, input)
      if (input.command?.action === 'session.import.baseline.' + phase) { if (phase === 'open') pendingHandle = result.handle; entered(); await blocked }
      return result
    }
    if (phase === 'read') pendingHandle = ((await stopping.call('session-management', opening, instances, call)) as any).handle
    const descriptor = phase === 'read' ? descriptors.at(-1)! : undefined
    const pending = phase === 'open' ? stopping.call('session-management', opening, instances, delayedCall) : stopping.call('session-management', { action: 'session.import.baseline.read', handle: pendingHandle, offset: 0, expectedIdentity }, [], delayedCall)
    await waiting
    try { await stopping.close() } finally { unblock() }
    await assert.rejects(pending, /stopped during opening|revoked during reading/)
    await assert.rejects(stopping.call('session-management', { ...close, handle: pendingHandle }, [], call), /stopping/)
    if (phase === 'open') await assert.rejects(descriptors.at(-1)!.stat(), /closed|EBADF/)
    else { assert.ok((await descriptor!.stat()).isFile()); await pool.call(sessionImportBaselineExportOwner(authority, owner), '', { action: 'session.export.close', handle: pendingHandle }); await assert.rejects(descriptor!.stat(), /closed|EBADF/) }
  }
  const { Context } = await import('@deepseek-ai/cordis'), { pathToFileURL } = await import('node:url')
  const { setupTelemetry } = await import('../../../../observability/telemetry/src/telemetry.js')
  const { IsolatedPlugin } = await import('../../../../framework/shared/plugin-isolation/isolated-plugin.js')
  const { createPluginIsolationObservation } = await import('../../../../observability/telemetry/src/adapters/plugin-isolation.js')
  const context = new Context(), telemetry = setupTelemetry({ serviceName: 'baseline-rpc-lifetime', nodeId: 'fixture', emit: () => {} }); telemetry.provide(context)
  const wrapper = join(root, 'execution-entry.mjs'), { packAgentExecution } = await import('../../../foundation/agent-execution/pack.js')
  const artifact = await packAgentExecution('1.0.13', join(root, 'execution-artifact.json'))
  await writeFile(wrapper, artifact.files['business.js']!)
  const worker = await IsolatedPlugin.start(context, { componentId: 'agent-execution', version: '1.0.13', hostApi: '5', moduleUrl: pathToFileURL(wrapper).href, journalDirectory: join(root, 'worker-journal'), config: { dataDir: root, businessUrl: serviceBinding, device: { nodeId: 'core-device' }, dependencies: true, extensions: testAgentExtensions().getSnapshot() }, observation: createPluginIsolationObservation(context) }, 5000, 5000)
  t.after(async () => { await worker.dispose(); await context.fiber.dispose(); await telemetry.shutdown() })
  const rpc = (command: unknown, selected: any[] = []) => worker.invoke('call', [{ action: 'session.import.baseline.dispatch', businessComponentId: 'session-management', command, instances: selected }, { componentId: 'agent-management' }], { callPlugin: call })
  const rpcOpened = await rpc(opening, instances) as any
  const rpcFirst = await rpc({ action: 'session.import.baseline.read', handle: rpcOpened.handle, offset: 0, expectedIdentity }) as SessionExportPage
  assert.equal(rpcFirst.done, false)
  const rpcLast = await rpc({ action: 'session.import.baseline.read', handle: rpcOpened.handle, offset: rpcFirst.nextOffset, expectedIdentity }) as SessionExportPage
  assert.equal(rpcLast.done, true); assert.deepEqual(rpcLast.metadata, metadata)
  loggedOut = true
  assert.deepEqual(await rpc({ action: 'session.import.baseline.close', handle: rpcOpened.handle, expectedIdentity }), { closed: true })
  await assert.rejects(descriptors.at(-1)!.stat(), /closed|EBADF/)
  loggedOut = false
  const leased = await rpc(opening, instances) as any
  await worker.dispose()
  await assert.rejects(worker.invoke('call', [{ action: 'session.import.baseline.dispatch', businessComponentId: 'session-management', command: { action: 'session.import.baseline.read', handle: leased.handle, offset: 0, expectedIdentity }, instances: [] }, { componentId: 'agent-management' }], { callPlugin: call }), /disposed|closed|stopped/)
  assert.ok((await descriptors.at(-1)!.stat()).isFile(), 'Worker unload revokes routing; provider retains its existing bounded lease')
  await pool.call(sessionImportBaselineExportOwner(authority, owner), '', { action: 'session.export.close', handle: leased.handle })
})

caseTest('baseline production entry points preserve the real peer caller and reserve adapter routing for Agent execution', {
  category: 'unit', reason: 'Instantiates the actual management, execution and adapter entry points with private installation-validation storage; verifies peer rejection and no-auth cleanup without probing or starting an installed native process.',
}, async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'baseline-entry-'))), previousVersion = (globalThis as any).BUNDLE_VERSION
  ;(globalThis as any).BUNDLE_VERSION = '0.0.0-test'
  const { Context } = await import('@deepseek-ai/cordis'), { setupTelemetry } = await import('../../../../observability/telemetry/src/telemetry.js')
  const ctx = new Context(), telemetry = setupTelemetry({ serviceName: 'baseline-entries', nodeId: 'fixture', emit: () => {} }); telemetry.provide(ctx)
  t.after(async () => { await ctx.fiber.dispose(); await telemetry.shutdown(); (globalThis as any).BUNDLE_VERSION = previousVersion; await rm(root, { recursive: true, force: true }) })
  const management = (await import('../../../foundation/agent-management/src/client/index.js')).default, execution = (await import('../../../foundation/agent-execution/src/client/index.js')).default, adapter = (await import('../../../domain/agent-adapter-icode/src/client/index.js')).default
  const config = (component: string) => ({ dataDir: join(root, 'state', 'plugins', component, 'data'), lifecycle: 'installation-validation' as const, ...(component === 'agent-management' || component === 'agent-execution' ? { extensions: testAgentExtensions() } : {}) })
  for (const component of ['agent-management', 'agent-execution', 'agent-adapter-icode']) await mkdir(config(component).dataDir, { recursive: true })
  await ctx.plugin(management, config('agent-management')); await ctx.plugin(execution, config('agent-execution')); await ctx.plugin(adapter, config('agent-adapter-icode'))
  const am = ctx.get('agent-management') as any, ae = ctx.get('agent-execution') as any, native = ctx.get('agent-adapter-icode') as any
  const expectedIdentity = { contractVersion: 1, subject: 'recipient', serviceBindingId: 'sha256:' + 'a'.repeat(64) }, command = { action: 'session.import.baseline.close', handle: randomUUID(), expectedIdentity }
  const forwarded: any[] = [], call = async (component: string, input: unknown) => { forwarded.push({ component, input }); return { closed: true } }
  for (const caller of [undefined, { componentId: 'team-collaboration' }, { componentId: 'data-platform' }]) await assert.rejects(am.call(command, call, caller), /session-management/)
  assert.equal(forwarded.length, 0)
  assert.deepEqual(await am.call(command, call, { componentId: 'session-management' }), { closed: true })
  assert.deepEqual(forwarded, [{ component: 'agent-execution', input: { action: 'session.import.baseline.dispatch', businessComponentId: 'session-management', command, instances: [] } }])
  const dispatch = forwarded[0].input
  await assert.rejects(ae.call(dispatch, call, { componentId: 'session-management' }), /management ownership/)
  await assert.rejects(ae.call({ ...dispatch, businessComponentId: 'team-collaboration' }, call, { componentId: 'agent-management' }), /management ownership/)
  await assert.rejects(ae.call({ ...dispatch, businessComponentId: 'data-platform' }, call, { componentId: 'agent-management' }), /management ownership/)
  await assert.rejects(ae.call(dispatch, call, { componentId: 'agent-management' }), /handle route is unavailable/)
  assert.equal(forwarded.length, 1, 'cleanup never asks for a current account or instance')
  const wrapped = { command: { action: command.action, handle: command.handle, owner: { adapterId: 'chrys', instanceId: '/private/icode', environment: 'local' }, authority: { subject: 'recipient', serviceBinding: 'https://service.test/', deviceId: 'core-device' } }, installation: {} }
  for (const caller of [undefined, { componentId: 'session-management' }, { componentId: 'data-platform' }, { componentId: 'agent-management' }]) await assert.rejects(native.call(wrapped, call, caller), /execution coordinator/)
  assert.deepEqual(await native.call(wrapped, call, { componentId: 'agent-execution' }), { closed: true })
  await assert.rejects(native.call({ action: 'session.export.close', handle: command.handle }, call, { componentId: 'agent-execution' }), /declared session peer/)
})

caseTest('iCode export rejects unknown required formats, missing state, duplicate keys and dangling external context', { category: 'unit', reason: 'Pure bounded parser contract rejects incomplete snapshots before any publication.' }, async () => {
  const sessionId = randomUUID()
  const valid = { meta: { schema_version: 1, session_id: sessionId, kind: 'chat' }, state: { messages: [], compressed_msgs: [], turn_counter: 1 }, session_checkpoint_id: 'checkpoint' }
  for (const source of [JSON.stringify({ ...valid, meta: { ...valid.meta, schema_version: 2 } }), JSON.stringify({ ...valid, future_top_level: 'unreadable' }), JSON.stringify({ ...valid, state: { ...valid.state, messages: [{ type: 'future_message' }] } }), JSON.stringify({ ...valid, state: { ...valid.state, messages: [{ type: 'message', contents: [{ type: 'data', uri: 'file:///private/material' }] }] } }), JSON.stringify(valid).replace('"state":', '"meta":{},"state":'), JSON.stringify(valid).slice(0, -1)]) {
    const parser = new SessionJson()
    assert.throws(() => { for (let i = 0; i < source.length; i += 7) parser.write(source.slice(i, i + 7)); parser.finish(sessionId) }, /unsupported-format/)
  }
  const forwardCompat = new SessionJson()
  forwardCompat.write(JSON.stringify({ ...valid, state: { ...valid.state, compaction_boundary_pending: true, future_optional_runtime_key: { active: true } } }))
  assert.equal(forwardCompat.finish(sessionId).checkpoint, 'checkpoint')
})
const fixture = resolve(import.meta.dirname, 'fixtures/native-rpc.mjs')
caseTest(
  'Codex native resume retains completion delivered before its admission response',
  {
    category: 'unit',
    reason:
      'An isolated native fixture delivers a terminal event before resume admission while returning stale active metadata; no inference is claimed.'
  },
  async () => {
    const root = await mkdtemp(join(tmpdir(), 'native-resume-race-')),
      config = {
        entry: process.execPath,
        args: [fixture, 'codex'],
        version: '0.160.1',
        configRoot: root
      },
      first = new CodexNativeSessions(config)
    let second: CodexNativeSessions | undefined
    try {
      const created = await first.call({ action: 'native.create', cwd: root })
      await first.dispose()
      second = new CodexNativeSessions({
        ...config,
        args: [fixture, 'codex', '--hydrate-race']
      })
      const resumed = await second.call({
        action: 'native.resume',
        sessionId: created.session.id
      })
      assert.equal(resumed.session.status, 'idle')
      assert.equal(resumed.connection, 'connected')
    } finally {
      await first.dispose()
      await second?.dispose()
      await rm(root, { recursive: true, force: true })
    }
  }
)
async function until(work: () => Promise<boolean>) {
  const deadline = Date.now() + 3000
  while (!(await work())) {
    if (Date.now() > deadline) throw new Error('Protocol deadline')
    await new Promise((r) => setTimeout(r, 10))
  }
}
caseTest(
  'Codex protocol preserves native IDs, multi-turn streaming, approval, cancellation and reconnect ownership',
  {
    category: 'unit',
    reason:
      'Native protocol state machines use isolated structured subprocesses; this does not claim real inference or full host acceptance.'
  },
  async () => {
    const root = await mkdtemp(join(tmpdir(), 'teams-native-protocol-'))
    await mkdir(join(root, 'work'))
    const config = {
        entry: process.execPath,
        args: [fixture, 'codex'],
        configRoot: root,
        version: '0.160.1'
      },
      service = new CodexNativeSessions(config)
    try {
      const created = await service.call({
        action: 'native.create',
        cwd: join(root, 'work')
      })
      assert.equal(created.session.cwd, join(root, 'work'))
      for (let turn = 0; turn < 2; turn++) {
        await service.call({
          action: 'native.send',
          sessionId: created.session.id,
          message: 'hello'
        })
        await until(
          async () =>
            (
              await service.call({
                action: 'native.read',
                sessionId: created.session.id
              })
            ).session.status === 'idle'
        )
      }
      const state = await service.call({
        action: 'native.read',
        sessionId: created.session.id
      })
      assert.equal(
        state.items.filter((v: any) => v.kind === 'assistant').length,
        2
      )
      assert.equal(state.items.at(-1).text, 'Native reply')
      assert.equal(
        (
          await service.call({
            action: 'native.changes',
            sessionId: created.session.id
          })
        ).changes[0].provenance,
        'native'
      )
      await service.call({
        action: 'native.send',
        sessionId: created.session.id,
        message: 'approval'
      })
      await until(
        async () =>
          (
            await service.call({
              action: 'native.read',
              sessionId: created.session.id
            })
          ).requests.length === 2
      )
      const requests = (
        await service.call({
          action: 'native.read',
          sessionId: created.session.id
        })
      ).requests
      await assert.rejects(
        service.call({
          action: 'native.respond',
          sessionId: 'other',
          requestId: requests[0].id,
          response: { decision: 'accept' }
        }),
        /resume/i
      )
      await service.call({
        action: 'native.respond',
        sessionId: created.session.id,
        requestId: requests[0].id,
        response: { decision: 'accept' }
      })
      await service.call({
        action: 'native.cancel',
        sessionId: created.session.id
      })
      await until(
        async () =>
          (
            await service.call({
              action: 'native.read',
              sessionId: created.session.id
            })
          ).session.status === 'idle'
      )
      await service.call({
        action: 'native.rename',
        sessionId: created.session.id,
        name: 'Native renamed'
      })
      await service.dispose()
      const reconnect = new CodexNativeSessions(config)
      try {
        const resumed = await reconnect.call({
          action: 'native.resume',
          sessionId: created.session.id,
          cwd: tmpdir()
        })
        assert.equal(resumed.session.cwd, join(root, 'work'))
        assert.equal(
          resumed.items.filter((v: any) => v.kind === 'assistant').length,
          3
        )
        await reconnect.call({
          action: 'native.delete',
          sessionId: created.session.id
        })
        assert.equal(
          (await reconnect.call({ action: 'native.list' })).sessions.length,
          0
        )
      } finally {
        await reconnect.dispose()
      }
    } finally {
      await service.dispose()
      await rm(root, { recursive: true, force: true })
    }
  }
)
for (const message of ['disconnect', 'invalid'])
  caseTest(
    `Codex ${message} separates connection failure from execution completion`,
    {
      category: 'unit',
      reason:
        'Native protocol state machines use isolated structured subprocesses; this does not claim real inference or full host acceptance.'
    },
    async () => {
      const root = await mkdtemp(join(tmpdir(), 'teams-disconnect-')),
        service = new CodexNativeSessions({
          entry: process.execPath,
          args: [fixture, 'codex'],
          configRoot: root,
          version: '0.160.1'
        })
      try {
        const s = await service.call({ action: 'native.create', cwd: root })
        await service.call({
          action: 'native.send',
          sessionId: s.session.id,
          message
        })
        await until(
          async () =>
            (
              await service.call({
                action: 'native.read',
                sessionId: s.session.id
              })
            ).connection === 'disconnected'
        )
        const state = await service.call({
          action: 'native.read',
          sessionId: s.session.id
        })
        assert.notEqual(state.session.status, 'idle')
        assert.ok(state.error)
        assert.deepEqual(state.requests, [])
      } finally {
        await service.dispose()
        await rm(root, { recursive: true, force: true })
      }
    }
  )
caseTest(
  'Pi protocol preserves multi-turn tools and rejects corrupt native inventory',
  {
    category: 'unit',
    reason:
      'Native protocol state machines use isolated structured subprocesses; this does not claim real inference or full host acceptance.'
  },
  async () => {
    const root = await mkdtemp(join(tmpdir(), 'teams-pi-protocol-')),
      service = new PiNativeSessions(
        { command: process.execPath, args: [fixture, 'pi'] },
        root
      )
    try {
      const s = await service.call({ action: 'native.create', cwd: root })
      for (let i = 0; i < 2; i++) {
        await service.call({
          action: 'native.send',
          sessionId: s.session.id,
          message: 'hi'
        })
        await until(
          async () =>
            (
              await service.call({
                action: 'native.read',
                sessionId: s.session.id
              })
            ).session.status === 'idle'
        )
      }
      const state = await service.call({
        action: 'native.read',
        sessionId: s.session.id
      })
      assert.equal(state.items.filter((v: any) => v.kind === 'tool').length, 2)
      assert.equal(
        (await service.call({ action: 'native.capabilities' })).capabilities
          .operations.delete,
        false
      )
      await mkdir(join(root, 'sessions', 'project'), { recursive: true })
      await writeFile(join(root, 'sessions/project/corrupt.jsonl'), 'not json')
      await assert.rejects(service.call({ action: 'native.list' }), SyntaxError)
    } finally {
      await service.dispose()
      await rm(root, { recursive: true, force: true })
    }
  }
)
caseTest(
  'iCode ACP maps original cwd, streamed updates and authoritative diffs',
  {
    category: 'unit',
    reason:
      'Native protocol state machines use isolated structured subprocesses; this does not claim real inference or full host acceptance.'
  },
  async () => {
    const root = await mkdtemp(join(tmpdir(), 'teams-chrys-protocol-')),
      service = new ChrysNativeSessions({
        entry: process.execPath,
        args: [fixture, 'chrys'],
        version: '0.28.0',
        environment: { CODEX_HOME: root }
      })
    try {
      const created = await service.call({ action: 'native.create', cwd: root })
      await service.call({
        action: 'native.send',
        sessionId: created.session.id,
        message: 'hi'
      })
      await until(
        async () =>
          (
            await service.call({
              action: 'native.read',
              sessionId: created.session.id
            })
          ).session.status === 'idle'
      )
      assert.equal(
        (
          await service.call({
            action: 'native.read',
            sessionId: created.session.id
          })
        ).items.find((item: any) => item.kind === 'assistant').text,
        'iCode reply'
      )
      assert.equal(
        (
          await service.call({
            action: 'native.changes',
            sessionId: created.session.id
          })
        ).changes[0].provenance,
        'native'
      )
      assert.equal(
        (await service.call({ action: 'native.capabilities' })).capabilities
          .operations.rename,
        false
      )
      await assert.rejects(service.call({ action: 'native.list' }), /text/)
      assert.equal(
        (await service.call({ action: 'native.list', cwd: root })).sessions[0]
          .id,
        created.session.id
      )
      await service.call({
        action: 'native.send',
        sessionId: created.session.id,
        message: 'second'
      })
      await until(
        async () =>
          (
            await service.call({
              action: 'native.read',
              sessionId: created.session.id
            })
          ).session.status === 'idle'
      )
      const completed = await service.call({
        action: 'native.read',
        sessionId: created.session.id
      })
      assert.deepEqual(
        completed.items.map((v: any) => v.kind),
        ['user', 'assistant', 'user', 'assistant']
      )
      await service.dispose()
      const resumed = new ChrysNativeSessions({
        entry: process.execPath,
        args: [fixture, 'chrys'],
        version: '0.28.0',
        environment: { CODEX_HOME: root }
      })
      try {
        await assert.rejects(
          resumed.call({
            action: 'native.resume',
            sessionId: created.session.id
          }),
          /original.*workspace/
        )
        const loaded = await resumed.call({
          action: 'native.resume',
          sessionId: created.session.id,
          cwd: root
        })
        assert.equal(loaded.session.cwd, root)
        assert.deepEqual(
          loaded.items.map((v: any) => v.kind),
          completed.items.map((v: any) => v.kind)
        )
      } finally {
        await resumed.dispose()
      }
    } finally {
      await service.dispose()
      await rm(root, { recursive: true, force: true })
    }
  }
)
caseTest(
  'iCode ACP reads the framed history a 0.30 engine declares, drops retracted text and refuses a declared-yet-bare history',
  {
    category: 'unit',
    reason:
      'The engine declares its extension surface in initialize (turn framing, retraction); the adapter follows the declaration instead of trying both history shapes, drops exactly the text the engine withdrew, keeps the connection alive when a retraction payload carries nothing it can act on, and fails explicitly when a declared-yet-bare body arrives instead of reading as an empty history.'
  },
  async () => {
    const root = await mkdtemp(join(tmpdir(), 'teams-chrys-framed-')),
      environment = {
        CODEX_HOME: root,
        TEAMS_NATIVE_FIXTURE_VERSION: '0.30.1',
        TEAMS_NATIVE_FIXTURE_EXTENSIONS: '1'
      },
      service = new ChrysNativeSessions({
        entry: process.execPath,
        args: [fixture, 'chrys'],
        version: '0.30.1',
        environment
      })
    let sessionId = ''
    try {
      const created = await service.call({ action: 'native.create', cwd: root })
      sessionId = created.session.id
      await service.call({
        action: 'native.send',
        sessionId: created.session.id,
        message: 'hi'
      })
      await until(
        async () =>
          (
            await service.call({
              action: 'native.read',
              sessionId: created.session.id
            })
          ).session.status === 'idle'
      )
      const completed = await service.call({
        action: 'native.read',
        sessionId: created.session.id
      })
      assert.deepEqual(
        completed.items.map((v: any) => v.kind),
        ['user', 'assistant']
      )
      assert.equal(
        completed.items.find((item: any) => item.kind === 'assistant').text,
        'iCode reply'
      )
      await service.call({
        action: 'native.send',
        sessionId: created.session.id,
        message: 'retract'
      })
      await until(async () => {
        const streaming = await service.call({
          action: 'native.read',
          sessionId: created.session.id
        })
        return (
          streaming.items.some((item: any) =>
            item.text.includes('引擎重试中')
          ) &&
          streaming.items.some((item: any) => item.text.includes('iCode reply'))
        )
      })
      const streaming = await service.call({
        action: 'native.read',
        sessionId: created.session.id
      })
      assert.equal(
        streaming.items.some((item: any) => item.text.includes('半截答案')),
        false
      )
      assert.equal(
        streaming.error,
        undefined,
        'a retraction payload with nothing to act on must not tear the session view down'
      )
      await until(
        async () =>
          (
            await service.call({
              action: 'native.read',
              sessionId: created.session.id
            })
          ).session.status === 'idle'
      )
      const afterRetraction = await service.call({
        action: 'native.read',
        sessionId: created.session.id
      })
      assert.deepEqual(
        afterRetraction.items.map((v: any) => v.kind),
        ['user', 'assistant', 'user', 'assistant']
      )
      assert.equal(
        afterRetraction.items.some((item: any) =>
          item.text.includes('半截答案')
        ),
        false
      )
      await service.dispose()
      const resumed = new ChrysNativeSessions({
        entry: process.execPath,
        args: [fixture, 'chrys'],
        version: '0.30.1',
        environment
      })
      try {
        const loaded = await resumed.call({
          action: 'native.resume',
          sessionId: created.session.id,
          cwd: root
        })
        assert.deepEqual(
          loaded.items.map((v: any) => v.kind),
          afterRetraction.items.map((v: any) => v.kind)
        )
      } finally {
        await resumed.dispose()
      }
    } finally {
      await service.dispose()
    }
    const bare = new ChrysNativeSessions({
      entry: process.execPath,
      args: [fixture, 'chrys'],
      version: '0.30.1',
      environment: { ...environment, TEAMS_NATIVE_FIXTURE_BARE_HISTORY: '1' }
    })
    try {
      await assert.rejects(
        bare.call({ action: 'native.read', sessionId, cwd: root }),
        /Invalid iCode native history entry/
      )
    } finally {
      await bare.dispose()
      await rm(root, { recursive: true, force: true })
    }
  }
)
caseTest(
  'iCode ACP retry notices label the scope lane and leave unknown scopes as-is',
  {
    category: 'unit',
    reason:
      'The scope of chrys/retry_attempt is an engine-internal lane name: since 0.31.0 the first lane is called wire (turn before it), and a user-selected engine may predate the rename. The adapter must map both spellings to the same readable label and show an unknown future value as-is instead of hiding or guessing it.'
  },
  async () => {
    const root = await mkdtemp(join(tmpdir(), 'teams-chrys-retry-')),
      service = new ChrysNativeSessions({
        entry: process.execPath,
        args: [fixture, 'chrys'],
        version: '0.31.0',
        environment: {
          CODEX_HOME: root,
          TEAMS_NATIVE_FIXTURE_VERSION: '0.31.0',
          TEAMS_NATIVE_FIXTURE_EXTENSIONS: '1'
        }
      })
    try {
      const created = await service.call({ action: 'native.create', cwd: root })
      await service.call({
        action: 'native.send',
        sessionId: created.session.id,
        message: 'retry-scopes'
      })
      await until(async () => {
        const streaming = await service.call({
          action: 'native.read',
          sessionId: created.session.id
        })
        return (
          streaming.items.filter((item: any) =>
            item.text.includes('引擎重试中')
          ).length >= 3
        )
      })
      const streaming = await service.call({
        action: 'native.read',
        sessionId: created.session.id
      })
      const retries = streaming.items.filter((item: any) =>
        item.text.includes('引擎重试中')
      )
      assert.equal(
        retries.length,
        3,
        `all three retry notices must render (got: ${JSON.stringify(streaming.items)})`
      )
      assert.equal(
        retries.filter((item: any) => item.text.includes('· 模型请求线路')).length,
        2,
        `wire and its pre-0.31.0 spelling turn must map to the same label (got: ${JSON.stringify(retries)})`
      )
      assert.ok(
        retries.some((item: any) => item.text.includes('· probe')),
        `an unknown scope must show the raw name instead of vanishing (got: ${JSON.stringify(retries)})`
      )
      await until(
        async () =>
          (
            await service.call({
              action: 'native.read',
              sessionId: created.session.id
            })
          ).session.status === 'idle'
      )
    } finally {
      await service.dispose()
      await rm(root, { recursive: true, force: true })
    }
  }
)
caseTest(
  'iCode native sessions accept any engine version that answers ACP protocol 1 and reject a protocol mismatch explicitly',
  {
    category: 'unit',
    reason:
      'The compatibility rule is the ACP protocol version, not a pinned engine application version: a 0.28.0-only fence silently disabled every native session operation on newer engines.'
  },
  async () => {
    const root = await mkdtemp(join(tmpdir(), 'teams-chrys-acp-version-'))
    const compatible = new ChrysNativeSessions({
      entry: process.execPath,
      args: [fixture, 'chrys'],
      version: '0.29.2',
      environment: {
        CODEX_HOME: root,
        TEAMS_NATIVE_FIXTURE_VERSION: '0.29.2'
      }
    })
    try {
      const capabilities = (
        await compatible.call({ action: 'native.capabilities' })
      ).capabilities
      assert.equal(capabilities.operations.list, true)
      assert.equal(capabilities.operations.create, true)
      const listed = await compatible.call({
        action: 'native.list',
        cwd: root
      })
      assert.ok(Array.isArray(listed.sessions))
    } finally {
      await compatible.dispose()
    }
    const mismatched = new ChrysNativeSessions({
      entry: process.execPath,
      args: [fixture, 'chrys'],
      version: '0.29.2',
      environment: {
        CODEX_HOME: root,
        TEAMS_NATIVE_FIXTURE_VERSION: '0.29.2',
        TEAMS_NATIVE_FIXTURE_PROTOCOL: '2'
      }
    })
    try {
      await assert.rejects(
        mismatched.call({ action: 'native.list', cwd: root }),
        /ACP protocol version mismatch/
      )
    } finally {
      await mismatched.dispose()
      await rm(root, { recursive: true, force: true })
    }
  }
)
caseTest(
  'codex native sessions accept any CLI version that answers the app-server handshake',
  {
    category: 'unit',
    reason:
      'The compatibility rule is the app-server protocol handshake, not a pinned CLI application version: an exact-version fence silently disabled every native session operation on other CLIs.'
  },
  async () => {
    const root = await mkdtemp(join(tmpdir(), 'teams-codex-version-'))
    const service = new CodexNativeSessions({
      entry: process.execPath,
      args: [fixture, 'codex'],
      configRoot: root,
      version: '0.161.0'
    })
    try {
      const capabilities = (
        await service.call({ action: 'native.capabilities' })
      ).capabilities
      assert.equal(capabilities.operations.list, true)
      const listed = await service.call({ action: 'native.list' })
      assert.ok(Array.isArray(listed.sessions))
    } finally {
      await service.dispose()
      await rm(root, { recursive: true, force: true })
    }
  }
)
caseTest(
  'native contracts reject invalid messages and preserve OpenCode v2 tool semantics',
  {
    category: 'unit',
    reason:
      'Native protocol state machines use isolated structured subprocesses; this does not claim real inference or full host acceptance.'
  },
  async () => {
    const compatible = new OpenCodeNativeSessions(process.execPath, '1.0.0')
    assert.equal(
      (await compatible.call({ action: 'native.capabilities' })).capabilities
        .operations.list,
      true
    )
    await assert.rejects(
      compatible.call({ action: 'native.list' }),
      /failed to start|startup deadline/
    )
    await compatible.dispose()
    assert.throws(() =>
      checkedAdapterDescription(
        {
          id: 'native-tool',
          name: 'Native tool',
          uiBundleId: 'native-tool',
          actions: ['native.call'],
          nativeSessions: 'true'
        },
        'native-tool'
      )
    )
    assert.throws(() =>
      checkedSessionCommand({
        action: 'native.send',
        sessionId: 'native',
        message: '   '
      })
    )
    assert.throws(() =>
      checkedSessionCommand({
        action: 'native.respond',
        sessionId: 'native',
        requestId: 'request',
        response: { answers: { q: 'string' } }
      })
    )
    assert.throws(() =>
      checkedSessionCommand({
        action: 'native.resume',
        sessionId: 'native',
        teamsSessionId: 'extra'
      })
    )
    const items = openCodeItems({
      id: 'message',
      type: 'assistant',
      content: [
        { type: 'text', text: 'reply' },
        {
          type: 'tool',
          name: 'read',
          state: {
            status: 'completed',
            content: [{ type: 'text', text: 'output' }]
          }
        }
      ]
    })
    assert.equal(items[1].kind, 'tool')
    assert.equal(items[1].text, 'output')
  }
)

caseTest(
  'OpenCode v2 uses an owned authenticated server and native history without workspace guessing',
  {
    category: 'unit',
    reason:
      'Native protocol state machines use isolated structured subprocesses; this does not claim real inference or full host acceptance.'
  },
  async () => {
    const { OpenCodeNativeSessions } = await import(
        '../../../domain/agent-adapter-opencode/src/client/native-sessions.js'
      ),
      root = await mkdtemp(join(tmpdir(), 'teams-opencode-protocol-'))
    const service = new OpenCodeNativeSessions(process.execPath, '2.0.9', [
      resolve(import.meta.dirname, 'fixtures/opencode-server.mjs'),
      root
    ])
    try {
      const s = await service.call({ action: 'native.create', cwd: root })
      assert.equal(s.session.cwd, root)
      assert.equal(s.session.title, undefined, 'a newly created native session does not have to have a title')
      assert.equal(
        (await service.call({ action: 'native.options' })).options.roles[0].id,
        'build'
      )
      await service.call({
        action: 'native.send',
        sessionId: s.session.id,
        message: 'hi'
      })
      await until(
        async () =>
          (
            await service.call({
              action: 'native.read',
              sessionId: s.session.id
            })
          ).session.status === 'idle'
      )
      const state = await service.call({
        action: 'native.read',
        sessionId: s.session.id
      })
      assert.equal(state.items.at(-1).text, 'Native OpenCode reply')
      assert.equal(
        (
          await service.call({
            action: 'native.resume',
            sessionId: s.session.id,
            cwd: 'ignored'
          })
        ).session.cwd,
        root
      )
      await service.call({
        action: 'native.rename',
        sessionId: s.session.id,
        name: 'Native renamed'
      })
      assert.equal(
        (await service.call({ action: 'native.list' })).sessions[0].title,
        'Native renamed'
      )
      await service.call({ action: 'native.read', sessionId: s.session.id, cursor: 'fixture-next-page' })
      for (const cancelled of [false, true]) {
        await service.call({ action: 'native.send', sessionId: s.session.id, message: 'ask-form' })
        await until(async () => (await service.call({ action: 'native.read', sessionId: s.session.id })).session.status === 'idle')
        const form = (await service.call({ action: 'native.read', sessionId: s.session.id })).requests[0]
        assert.equal(form.id, 'frm_fixture')
        assert.deepEqual(form.questions[1].options, ['a', 'b'])
        await service.call({ action: 'native.respond', sessionId: s.session.id, requestId: form.id,
          response: cancelled ? {cancelled:true} : {answers:{name:['Ada'],choices:['a','b']}} })
        assert.equal((await service.call({ action: 'native.read', sessionId: s.session.id })).requests.length, 0)
      }
      assert.deepEqual(JSON.parse(await readFile(join(root, 'form-answer.json'), 'utf8')), {answer:{name:'Ada',choices:['a','b']}})
      await service.call({
        action: 'native.send',
        sessionId: s.session.id,
        message: 'oversized-history'
      })
      await assert.rejects(
        service.call({ action: 'native.read', sessionId: s.session.id }),
        /history view limit/
      )
      await service.call({ action: 'native.delete', sessionId: s.session.id })
      assert.equal(
        (await service.call({ action: 'native.list' })).sessions.length,
        0
      )
    } finally {
      await service.dispose()
      await rm(root, { recursive: true, force: true })
    }
  }
)

caseTest('OpenCode rejects incorrect credentials and foreign server identity and cleans up the owned process', {
  category: 'unit', reason: 'Structured subprocess fixtures exercise the real authentication handshake, identity validation and shutdown; no model or external server is used.'
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'teams-opencode-rejected-'))
  try {
    for (const mode of ['wrong-auth', 'wrong-version', 'wrong-url']) {
      const service = new OpenCodeNativeSessions(process.execPath, '2.0.9', [resolve(import.meta.dirname, 'fixtures/opencode-server.mjs'), root], {...process.env,FIXTURE_MODE:mode})
      try {
        await assert.rejects(service.call({action:'native.create',cwd:root}), mode === 'wrong-auth' ? /info rejected \(401\)/ : /identity is not verified/)
        const pid = Number(await readFile(join(root, 'server-pid'), 'utf8'))
        assert.throws(() => process.kill(pid, 0), {code:'ESRCH'})
      } finally { await service.dispose() }
    }
  } finally { await rm(root, {recursive:true,force:true}) }
})

caseTest('rejected iCode session loads never leave a connected cache or accept a subsequent send', {
  category: 'unit', reason: 'The native subprocess rejects every load with the real contention error shape; retries must reach the protocol instead of returning a fabricated connected state.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'native-load-error-'))
  const config = { entry: process.execPath, version: '0.28.0', args: [fixture, 'chrys'], environment: { CHRYS_SESSION_ROOT: root, CODEX_HOME: root } }
  const creator = new ChrysNativeSessions(config), service = new ChrysNativeSessions({ ...config, args: [...config.args, '--load-rejected'] })
  try {
    const session = await creator.call({ action: 'native.create', cwd: root })
    await creator.dispose()
    for (let attempt = 0; attempt < 2; attempt++) await assert.rejects(service.call({ action: 'native.resume', cwd: root, sessionId: session.session.id }), { message: '原 iCode 会话已在进程 123 中打开，请回到原会话。' })
    await assert.rejects(service.call({ action: 'native.send', sessionId: session.session.id, message: 'must not run' }), /Resume the native iCode session first/)
  } finally { await creator.dispose(); await service.dispose(); await rm(root, { recursive: true, force: true }) }
})

caseTest('iCode request errors expose actionable categories without protocol secrets', {
  category: 'unit', reason: 'Projects installed ACP error categories while excluding arbitrary diagnostic strings and credentials from UI messages.',
}, () => {
  const samples = [
    ["Session 'original' not found. private-token", /会话不存在/],
    ['AgentProfileLoadError: private-token', /角色配置无法加载/],
    ['ModelProfileLoadError: private-token', /模型配置无法加载/],
    ['PermissionError: private-token', /文件权限/],
    ['unknown private-token', /iCode 拒绝请求（内部错误）/],
    [{ code: -32603, message: 'FileNotFoundError: private-token', data: { details: 'FileNotFoundError: private-token' } }, /^iCode 拒绝请求（内部错误：FileNotFoundError）/,],
    [{ code: -32602, message: 'Invalid params', data: { errors: [{ loc: 'private-token' }] } }, /^iCode 拒绝请求（请求参数无效）/],
    [{ code: -32000, message: 'private-token' }, /^iCode 拒绝请求（错误码 -32000）/],
    [{ code: -32601, message: 'Method not found', data: { method: 'chrys/does_not_exist' } }, /^所选 iCode 版本不支持接口 chrys\/does_not_exist，/],
    [{ code: -32601, message: 'Method not found', data: { method: 'private-token' } }, /^iCode 拒绝请求（版本不支持该接口）/],
    [{ message: 'private-token' }, /^iCode 拒绝请求，/],
  ] as const
  for (const [sample, expected] of samples) {
    const error = typeof sample === 'string' ? { code: -32603, message: 'Internal error', data: { details: sample } } : sample
    const message = chrysRequestError(error)
    assert.match(message, expected); assert.doesNotMatch(message, /private-token/)
  }
})

caseTest('explicit invocation rebuild adopts four original business sessions and rejects ambiguous, revoked and conflicting sources', {
  category: 'unit', reason: 'Exercises the production original-receipt producer, uniqueness coordinator and adapter atomic adoption against persisted session files; no model, live installation or business write is involved.',
}, async () => {
  const { Context } = await import('@deepseek-ai/cordis')
  const { setupTelemetry } = await import('../../../../observability/telemetry/src/telemetry.js')
  const { fixture } = await import('./coordinator-fixture.js')
  const { root: bundleRoot, plugin } = await fixture(), ctx = new Context()
  const telemetry = setupTelemetry({ serviceName: 'invocation-rebuild-contract', nodeId: 'device', emit: () => undefined }); telemetry.provide(ctx)
  const { ContextPackageCoordinator } = await import('../../../foundation/agent-execution/src/client/context-coordinator.js')
  const { AgentAdapterRegistry } = await import('@icode-teams/plugin-sdk/foundation/agent-runtime')
  const { rebuildInvocations, selectOriginalInvocations } = await import('../../../foundation/agent-execution/src/client/invocation-rebuild.js')
  const { adoptOriginalInvocation } = await import('../../../domain/agent-adapter-icode/src/client/invocation-adoption.js')
  const root = await realpath(await mkdtemp(join(tmpdir(), 'receipt-invocation-'))), data = join(root, 'execution'), adapterData = join(root, 'adapter')
  const owner = { adapterId: 'chrys', instanceId: '/exact/icode', environment: 'local' as const }, serviceBinding = 'https://service.test/', authority = { subject: 'original-owner', serviceBinding, deviceId: 'device' }
  const identity = { contractVersion: 1 as const, subject: authority.subject, serviceBindingId: 'sha256:' + createHash('sha256').update(serviceBinding).digest('hex') }
  const canonical = (value: unknown) => JSON.stringify(value, (_key, v) => v && typeof v === 'object' && !Array.isArray(v) ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => a.localeCompare(b))) : v)
  const digest = (value: unknown) => createHash('sha256').update(canonical(value)).digest('hex'), idDigest = (value: string) => createHash('sha256').update(value).digest('hex')
  const targets = Array.from({ length: 4 }, () => ({ sessionId: randomUUID(), cwd: root }))
  const partition = join(data, 'context-packages', digest([serviceBinding, authority.subject, authority.deviceId, 'team-collaboration']))
  const installation: ChrysInstallation = { entry: owner.instanceId, target: '/exact/runtime', version: '0.29.2', method: 'external', owner: 'test', environment: {}, paths: { config: { path: root, confidence: 'verified' }, sessionRoot: { path: root, confidence: 'verified' } } }
  let allowed = true, selectedDirectory = '/different/current-selection', writes = 0
  const call = async (component: string, input: any): Promise<any> => {
    if (component === 'account-access') { assert.equal(input.action, 'request-identity'); return identity }
    if (input.action === 'adapter.describe') return { id: 'chrys', name: 'iCode', uiBundleId: component, actions: [] }
    if (component === 'agent-adapter-icode' && input.command?.action === 'work.invocation.adopt') return adopt(input.command.native, input.command.invocation)
    throw new Error('Unexpected invocation rebuild peer')
  }
  const configuration = { dataDir: data, businessUrl: serviceBinding, device: { nodeId: 'device' }, launcher: { commandPath: '/exact/teams' }, dispatch: { call: async (_component: string, input: any) => {
    if (input.action === 'launch.authority') return { contractVersion: 1, subject: authority.subject }
    if (input.action === 'context.authorize') { if (!allowed) throw new Error('permission denied'); return { subject: authority.subject, serviceBinding } }
    assert.equal(input.action, 'launch.directory-verify'); assert.equal(input.root, root); assert.notEqual(input.root, selectedDirectory)
    return { subject: authority.subject, valid: true, root }
  } } } as any
  const coordinator = new ContextPackageCoordinator(configuration, new AgentAdapterRegistry([]))
  const writeReceipt = async (index: number, requestId: string, resume = false) => {
    const manifest = { contractVersion: 1, packageId: 'package-' + index, version: '1', inlineContext: { version: '1', value: { projectId: 'project-' + index, taskId: 'task-' + index, ...(index === 1 ? { nodeId: 'node' } : {}) } }, materials: [] }
    const plan = { projectId: 'project-' + index, owner, directory: { bindingId: 'original', expectedRevision: 1 }, configuration: { role: 'Code', model: 'model' }, manifest }
    const target = targets[index], receipt = { contractVersion: 1, requestId, authority, owner, directory: root, manifest, manifestSha256: digest(manifest), preparation: 'prepared', context: 'loaded', start: 'started', association: { status: 'linked', id: requestId }, native: target }
    const saved = { contractVersion: 1, businessComponentId: 'team-collaboration', plan, requestSha256: digest(resume ? { plan, resume: target } : plan), receipt, ...(resume ? { resume: target } : {}) }
    const file = join(partition, idDigest(requestId) + '.json'); await writeFile(file, JSON.stringify(saved), { mode: 0o600 }); return file
  }
  const adopt = async (native: {sessionId:string;cwd:string}, invocation: Record<string, string>) => { const result = await adoptOriginalInvocation(adapterData, installation, { action: 'work.invocation.adopt', native, invocation }, { componentId: 'agent-execution' }, async () => identity); writes++; return result }
  try {
    await mkdir(partition, { recursive: true, mode: 0o700 })
    for (const [index, target] of targets.entries()) {
      await writeReceipt(index, 'initial-' + index)
      const directory = join(root, 'sessions', target.sessionId.replaceAll('-', '').slice(0, 12)); await mkdir(directory, { recursive: true, mode: 0o700 })
      await writeFile(join(directory, 'session.json'), JSON.stringify({ meta: { schema_version: 1, session_id: target.sessionId, kind: 'chat', primary_cwd: root, agent_profile: 'Code', model_profile_id: 'model' }, state: { messages: [], compressed_msgs: [], turn_counter: 0 }, session_checkpoint_id: 'checkpoint' }), { mode: 0o600 })
    }
    await writeReceipt(1, 'later-resume', true)
    const { workLaunch } = await import('../../../domain/agent-adapter-icode/src/client/work-launch.js')
    await assert.rejects(workLaunch(adapterData, installation, { action: 'work.session.resume', native: { ...owner, ...targets[0] } }), /business-binding-required/)
    const sources = await coordinator.invocationSources(targets, call)
    assert.equal(sources.length, 5)
    const initial = sources.find(source => source.context.source.sessionId === targets[0].sessionId)!
    const firstHop = { ...initial, initial: false, context: { ...initial.context, locator: { ...initial.context.locator, requestId: 'first-hop' } }, continues: { ...targets[0], requestId: initial.context.locator.requestId } }
    const secondHop = { ...firstHop, context: { ...initial.context, locator: { ...initial.context.locator, requestId: 'second-hop' } }, continues: { ...targets[0], requestId: 'first-hop' } }
    assert.equal(selectOriginalInvocations(owner, [targets[0]], [secondHop, initial, firstHop])[0].original.context.locator.requestId, 'initial-0')
    assert.throws(() => selectOriginalInvocations(owner, [targets[0]], [initial, firstHop, { ...secondHop, continues: { ...targets[0], requestId: 'missing-parent' } }]), /parent is missing/)
    assert.throws(() => selectOriginalInvocations(owner, [targets[0]], [initial, { ...firstHop, continues: { ...targets[0], requestId: 'second-hop' } }, secondHop]), /cycle/)

    await assert.rejects(rebuildInvocations(owner, targets, [...sources, { ...sources.find(source => source.initial)!, context: { ...sources.find(source => source.initial)!.context, locator: { requestId: 'second-initial', componentId: 'team-collaboration' } } }], adopt), /ambiguous/); assert.equal(writes, 0)
    await assert.rejects(rebuildInvocations(owner, targets, sources.map(source => source.initial ? source : { ...source, continues: undefined }), adopt), /continuation/); assert.equal(writes, 0)
    await assert.rejects(rebuildInvocations(owner, [{ ...targets[0], cwd: '/wrong/original-directory' }], sources, adopt), /directory or installation/); assert.equal(writes, 0)
    await assert.rejects(rebuildInvocations(owner, [{ sessionId: randomUUID(), cwd: root }], sources, adopt), /not found/); assert.equal(writes, 0)
    await assert.rejects(rebuildInvocations(owner, targets, sources.map(source => source.initial ? source : { ...source, context: { ...source.context, scope: { projectId: 'different-project' } } }), adopt), /disagree/); assert.equal(writes, 0)
    allowed = false; await assert.rejects(rebuildInvocations(owner, targets, sources, adopt), /permission denied/); assert.equal(writes, 0); allowed = true
    await ctx.plugin(plugin, { ...configuration, extensions: testAgentExtensions() })
    const api = ctx.get('agent-execution') as any
    const request = { action: 'work.invocation.rebuild', owner, natives: targets, instances: [{ owner, name: 'iCode', installation: { id: owner.instanceId, entry: owner.instanceId, target: installation.target, configRoot: root } }] }
    await assert.rejects(api.call(request, call), /management owner/)
    await assert.rejects(api.call(request, call, { componentId: 'team-collaboration' }), /management owner/)
    const result = await api.call(request, call, { componentId: 'agent-management' }); assert.equal(result.results.length, 4); assert.equal(writes, 4)
    for (const [index, native] of targets.entries()) {
      const binding = await readSessionBinding(adapterData, installation, native); assert.ok(binding)
      const context = checkedWorkInvocationContext(binding.invocation.ICODE_TEAMS_INVOCATION_CONTEXT)
      assert.equal(context.locator.requestId, 'initial-' + index); assert.equal(context.scope.projectId, 'project-' + index); assert.equal(context.source.cwd, root)
    }
    selectedDirectory = '/another/current-selection'; await rebuildInvocations(owner, targets, await coordinator.invocationSources(targets, call), adopt)
    const original = await readSessionInvocation(adapterData, installation, targets[1]); assert.ok(original)
    const changed = checkedWorkInvocationContext(original.ICODE_TEAMS_INVOCATION_CONTEXT); changed.locator.requestId = 'later-resume'
    const wrong = { ...original, ICODE_TEAMS_CONTEXT_PACKAGE: JSON.stringify(changed.locator), ICODE_TEAMS_INVOCATION_CONTEXT: JSON.stringify(changed) }
    await assert.rejects(adoptOriginalInvocation(adapterData, installation, { action: 'work.invocation.adopt', native: targets[1], invocation: wrong }, { componentId: 'agent-execution' }, async () => identity), /exact original locator/)
    await assert.rejects(adoptOriginalInvocation(adapterData, installation, { action: 'work.invocation.adopt', native: targets[1], invocation: original, owner: 'agent-execution' }, undefined, async () => identity), /source owner/)
    for (const current of [{ ...identity, subject: 'different' }, { ...identity, serviceBindingId: 'sha256:' + 'b'.repeat(64) }]) await assert.rejects(adoptOriginalInvocation(adapterData, installation, { action: 'work.invocation.adopt', native: targets[1], invocation: original }, { componentId: 'agent-execution' }, async () => current), /account or service changed/)
    const corrupt = join(adapterData, 'session-invocations', idDigest(JSON.stringify([root, targets[1].sessionId])) + '.json')
    const fixedBytes = await readFile(corrupt, 'utf8')
    if (process.platform !== 'win32' && process.getuid?.() !== 0) {
      await chmod(corrupt, 0)
      try { await assert.rejects(rebuildInvocations(owner, targets, sources, adopt), error => error instanceof Error && (error.cause as NodeJS.ErrnoException)?.code === 'EACCES') } finally { await chmod(corrupt, 0o600) }
    }
    await assert.rejects(rebuildInvocations(owner, targets, sources, async () => { throw Object.assign(new Error('fixture denied read'), { code: 'EACCES' }) }), error => error instanceof Error && (error.cause as NodeJS.ErrnoException)?.code === 'EACCES')
    assert.equal(await readFile(corrupt, 'utf8'), fixedBytes)
    await rename(corrupt, corrupt + '.original'); await symlink(process.platform === 'win32' ? dirname(corrupt) : corrupt + '.original', corrupt, process.platform === 'win32' ? 'junction' : 'file')
    await assert.rejects(rebuildInvocations(owner, targets, sources, adopt), error => error instanceof Error && (process.platform === 'win32' ? /unsafe-path|EPERM|EISDIR/.test(String(error.cause)) : (error.cause as NodeJS.ErrnoException)?.code === 'ELOOP'))
    await rm(corrupt); await rename(corrupt + '.original', corrupt)
    await writeFile(corrupt, '{damaged')
    await assert.rejects(rebuildInvocations(owner, targets, sources, adopt), error => error instanceof Error && error.cause instanceof SyntaxError); assert.equal(await readFile(corrupt, 'utf8'), '{damaged')
    const badReceipt = join(partition, idDigest('initial-0') + '.json'); await writeFile(badReceipt, '{damaged')
    await assert.rejects(coordinator.invocationSources(targets, call), SyntaxError)
  } finally { await ctx.fiber.dispose(); await telemetry.shutdown(); await rm(bundleRoot, { recursive: true, force: true }); await rm(root, { recursive: true, force: true }) }
})

function exportExpiryClock() {
  let now = 1000, next = 0, fired = 0
  const tasks = new Map<number, { at: number; callback: () => void }>()
  return {
    now: () => now,
    schedule(callback: () => void, delayMs: number) { const id = ++next; tasks.set(id, { at: now + delayMs, callback }); return () => { tasks.delete(id) } },
    advance(ms: number, dispatch = true) { now += ms; if (dispatch) for (const [id, task] of [...tasks]) if (task.at <= now) { tasks.delete(id); fired++; task.callback() } },
    get pending() { return tasks.size },
    get fired() { return fired },
  }
}
async function expiryPreparedSnapshot(root: string) {
  const path = join(root, 'prepared.snapshot'), raw = receiverReportNativeFixture.inherited.baseline, document = JSON.parse(raw)
  await writeFile(path, raw, { mode: 0o600 })
  const metadata: SessionExportMetadata = { format: 'icode-session-json', schemaVersion: 1, sessionId: document.meta.session_id, checkpoint: document.session_checkpoint_id, sha256: createHash('sha256').update(raw).digest('hex'), bytes: Buffer.byteLength(raw), turnCounter: document.state.turn_counter, completeness: 'saved-native-state', history: 'current-saved-branch' }
  return { path, metadata }
}

caseTest('prepared baseline expiry actively closes real descriptors and restores the existing four-handle capacity', {
  category: 'unit', reason: 'A controlled scheduler advances the existing five-minute lease while real private FileHandles prove active cleanup without another provider call, capacity recovery and timer disposal. No receipt or native execution is synthesized.',
}, async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'baseline-active-expiry-'))), clock = exportExpiryClock(), service = new ChrysSessionExports(clock), files: Awaited<ReturnType<typeof open>>[] = []
  const { handleLifetimeMs, maxOpenExports } = (await import('@icode-teams/plugin-sdk/foundation/agent-runtime')).sessionExportCapabilities
  try {
    const { path, metadata } = await expiryPreparedSnapshot(root)
    for (let i = 0; i < maxOpenExports; i++) { const fd = await open(path, 'r'); files.push(fd); await service.admitPrepared('recipient', fd, metadata, path) }
    assert.equal(maxOpenExports, 4); assert.equal(handleLifetimeMs, 300000); assert.equal(clock.pending, 1)
    clock.advance(handleLifetimeMs - 1)
    for (const fd of files) assert.ok((await fd.stat()).isFile())
    clock.advance(1)
    await new Promise<void>(resolve => setImmediate(resolve))
    for (const fd of files) await assert.rejects(fd.stat(), /closed|EBADF/)
    assert.equal(clock.pending, 0)
    for (let i = 0; i < maxOpenExports; i++) { const fd = await open(path, 'r'); files.push(fd); await service.admitPrepared('recipient', fd, metadata, path) }
    const extra = await open(path, 'r'); files.push(extra)
    await assert.rejects(service.admitPrepared('recipient', extra, metadata, path), /capacity-exceeded/)
    assert.ok((await extra.stat()).isFile(), 'Failed admission leaves its fd with the caller')
    assert.equal(clock.pending, 1)
    await service.close(); assert.equal(clock.pending, 0)
    const fired = clock.fired; clock.advance(2 * handleLifetimeMs); assert.equal(clock.fired, fired)
    for (const fd of files.slice(maxOpenExports, -1)) await assert.rejects(fd.stat(), /closed|EBADF/)
  } finally { await service.close(); await Promise.all(files.map(fd => fd.close())); await rm(root, { recursive: true, force: true }) }
})

caseTest('a busy baseline read cannot renew an expired lease or return body after retirement', {
  category: 'unit', reason: 'Real fd reads pause only their promise delivery; active expiry, a delayed timer and an explicit close must retire the fd and reject the in-flight body. This checks provider ownership rather than a native/model workflow.',
}, async () => {
  const { handleLifetimeMs } = (await import('@icode-teams/plugin-sdk/foundation/agent-runtime')).sessionExportCapabilities
  for (const mode of ['active-expiry', 'delayed-expiry', 'explicit-close']) {
    const root = await realpath(await mkdtemp(join(tmpdir(), 'baseline-busy-expiry-'))), clock = exportExpiryClock(), service = new ChrysSessionExports(clock)
    let fd: Awaited<ReturnType<typeof open>> | undefined, releaseRead!: () => void
    const held = new Promise<void>(resolve => { releaseRead = resolve })
    try {
      const { path, metadata } = await expiryPreparedSnapshot(root); fd = await open(path, 'r')
      const admitted = await service.admitPrepared('recipient', fd, metadata, path), originalRead = fd.read
      let entered!: () => void
      const started = new Promise<void>(resolve => { entered = resolve })
      fd.read = (async (...args: unknown[]) => { const result = await Reflect.apply(originalRead, fd, args); entered(); await held; return result }) as typeof fd.read
      const reading = service.call('recipient', '', { action: 'session.export.read', handle: admitted.handle, offset: 0 })
      const rejected = assert.rejects(reading, /export handle expired or was closed/)
      await started
      if (mode === 'explicit-close') await service.call('recipient', '', { action: 'session.export.close', handle: admitted.handle })
      else clock.advance(handleLifetimeMs, mode === 'active-expiry')
      if (mode !== 'delayed-expiry') { await new Promise<void>(resolve => setImmediate(resolve)); await assert.rejects(fd.stat(), /closed|EBADF/) }
      releaseRead(); await rejected
      await assert.rejects(fd.stat(), /closed|EBADF/)
      await assert.rejects(service.call('recipient', '', { action: 'session.export.read', handle: admitted.handle, offset: 0 }), /export handle expired|another caller/)
      assert.equal(clock.pending, 0)
      const fresh = await open(path, 'r'), next = await service.admitPrepared('recipient', fresh, metadata, path)
      await service.call('recipient', '', { action: 'session.export.close', handle: next.handle }); await assert.rejects(fresh.stat(), /closed|EBADF/)
      await service.close(); assert.equal(clock.pending, 0)
    } finally { releaseRead(); await service.close(); await fd?.close(); await rm(root, { recursive: true, force: true }) }
  }
})

caseTest('baseline expiry cleanup failure is explicit and never reports released capacity or successful shutdown', {
  category: 'unit', reason: 'A close failure injected on a real private fd verifies the background error is retained for subsequent calls and lifecycle disposal; the test restores and closes its own fd explicitly.',
}, async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'baseline-expiry-failure-'))), clock = exportExpiryClock(), service = new ChrysSessionExports(clock)
  const { handleLifetimeMs } = (await import('@icode-teams/plugin-sdk/foundation/agent-runtime')).sessionExportCapabilities
  let fd: Awaited<ReturnType<typeof open>> | undefined, originalClose: (() => Promise<void>) | undefined
  try {
    const { path, metadata } = await expiryPreparedSnapshot(root); fd = await open(path, 'r'); originalClose = fd.close.bind(fd)
    fd.close = async () => { throw new Error('controlled descriptor close failure') }
    const admitted = await service.admitPrepared('recipient', fd, metadata, path)
    clock.advance(handleLifetimeMs); await new Promise<void>(resolve => setImmediate(resolve))
    assert.ok((await fd.stat()).isFile())
    await assert.rejects(service.call('recipient', '', { action: 'session.export.close', handle: admitted.handle }), /controlled descriptor close failure/)
    const extra = await open(path, 'r')
    try { await assert.rejects(service.admitPrepared('recipient', extra, metadata, path), /controlled descriptor close failure/); assert.ok((await extra.stat()).isFile()) } finally { await extra.close() }
    await assert.rejects(service.close(), /Session export cleanup failed/); assert.equal(clock.pending, 0)
    await assert.rejects(service.call('recipient', '', { action: 'session.export.close', handle: admitted.handle }), /stopping/)
  } finally { if (originalClose) await originalClose(); await rm(root, { recursive: true, force: true }) }
})

caseTest('native trajectory parser preserves latest turn log identity and rejects malformed boundaries', { category: 'unit', reason: 'The current native serialized array schema must preserve real turn numbers rather than treating array offsets as turn identity.' }, () => {
  const sessionId = randomUUID()
  const parse = (turn_log: unknown) => {
    const parser = new SessionJson()
    parser.write(JSON.stringify({ meta: { schema_version: 1, session_id: sessionId, kind: 'chat' }, state: { messages: [], compressed_msgs: [], turn_counter: 19, chrys_trajectory: { turn_log } }, session_checkpoint_id: 'checkpoint' }))
    parser.finish(sessionId, 'checkpoint'); return parser
  }
  const valid = parse([{ turn_number: 19, turn_id: 'turn-nineteen', opening_item_id: 'original', started_sequence: 80 }])
  assert.equal(valid.trajectoryBaselineValid, true)
  assert.deepEqual(valid.trajectoryBaseline, { turnCount: 1, maxTurnNumber: 19, maxStartedSequence: 80 })
  const absent = parse([{ turn_number: 19, turn_id: 'turn-nineteen', opening_item_id: 'original' }])
  assert.equal(absent.trajectoryBaselineValid, true)
  assert.equal(absent.trajectoryBaseline.maxStartedSequence, null)
  assert.equal(parse([{ turn_number: 19, turn_id: 'turn', started_sequence: 0 }]).trajectoryBaseline.maxStartedSequence, 0)
  for (const value of [null, '80', -1, 1.5, true, {}, []]) {
    const invalid = parse([{ turn_number: 19, turn_id: 'turn', started_sequence: value }])
    assert.equal(invalid.trajectoryBaselineValid, false)
    assert.match(invalid.trajectoryError!, /started_sequence/)
  }
  for (const value of [{}, []]) {
    assert.equal(parse([{ turn_number: value, turn_id: 'turn' }]).trajectoryBaselineValid, false)
    assert.equal(parse([{ turn_number: 19, turn_id: value }]).trajectoryBaselineValid, false)
  }
  assert.equal(parse([{ turn_id: 'missing-number', started_sequence: 80 }]).trajectoryBaselineValid, false)
  assert.equal(parse([{ turn_number: -1, turn_id: 'invalid', started_sequence: 80 }]).trajectoryBaselineValid, false)
})

caseTest('a native import survives a real Core timeout and reuses its persisted child after recovery', {
  category: 'unit', reason: 'Real Core worker/HTTP deadlines and production native import staging/journals run with a controlled 35-second native verification process. This proves timeout recovery and process ownership, not native model correctness.', timeout: 90000,
}, async () => {
  const { startCore } = await import('../../../../framework/client/core/src/runtime.js')
  const { build } = await import('esbuild')
  const root = await realpath(await mkdtemp(join(tmpdir(), 'native-core-timeout-'))), bundle = join(root, 'bundle'), receiver = join(root, 'receiver'), nativeRoot = join(root, 'native'), jobs = join(root, 'jobs'), sourceRoot = join(root, 'source')
  for (const path of [bundle, receiver, nativeRoot, jobs, sourceRoot]) await mkdir(path, { mode: 0o700 })
  const nativePort = join(root, process.platform === 'win32' ? 'native-port.exe' : 'native-port.cjs'), launches = join(root, 'native-launches'), worker = join(root, 'worker-pid')
  await writeNativeExecutable(nativePort, `#!${process.execPath}\nconst fs=require('node:fs');fs.appendFileSync(${JSON.stringify(launches)},process.pid+'\\n');const q=JSON.parse(process.argv.at(-1));setTimeout(()=>{process.stdout.write(JSON.stringify({liveMessages:1,compressedBlocks:0,compressedMessages:0,historySha256:'a'.repeat(64),sourceHistorySha256:'a'.repeat(64),restoredUnfinishedTurn:false,cwd:q.cwd,role:q.role,model:q.model,baseline:'receiver-captured',nativePeakRssBytes:1})+'\\n')},35000)`)
  const installation = { entry: nativePort, target: nativePort, version: '0.35.2', method: 'external', owner: 'test', environment: {}, paths: { config: { path: nativeRoot, confidence: 'verified' }, sessionRoot: { path: nativeRoot, confidence: 'verified' }, python: { path: nativePort, confidence: 'verified' } } }
  const authority = { subject: 'recipient', serviceBinding: 'http://service/', deviceId: 'receiver-device' }, owner = { adapterId: 'chrys', instanceId: nativePort, environment: 'local' }, key = 'c'.repeat(64), requestId = 'slow-native'
  const sourceId = randomUUID(), sourceFile = join(sourceRoot, 'session.json'), doc = { meta: { schema_version: 1, app_version: '0.35.2', session_id: sourceId, kind: 'chat', primary_cwd: '/source', working_dirs: [] }, session_checkpoint_id: 'original', state: { turn_counter: 1, messages: [{ type: 'message', role: 'user', contents: [{ type: 'text', text: 'Original history' }] }], compressed_msgs: [] } }, bytes = Buffer.from(JSON.stringify(doc))
  await writeFile(sourceFile, bytes, { mode: 0o600 })
  const plan = { snapshot: { path: sourceFile, metadata: { format: 'icode-session-json', schemaVersion: 1, sessionId: sourceId, checkpoint: 'original', sha256: createHash('sha256').update(bytes).digest('hex'), bytes: bytes.length, turnCounter: 1, completeness: 'saved-native-state', history: 'current-saved-branch' } }, source: { snapshotId: 'fixed', streamId: 'source', contributorId: 'author', deviceId: 'source-device', cwd: '/source' }, mapping: [{ sourceRoot: '/source', targetRoot: receiver }], configuration: { role: 'Code', model: 'fixture' } }
  const source = `import {ChrysSessionImports} from ${JSON.stringify(resolve('business/domain/agent-adapter-icode/src/client/session-import.ts'))};import {writeFile} from 'node:fs/promises';export const version='1.0.0';export default ctx=>{const importer=new ChrysSessionImports(${JSON.stringify(jobs)},${JSON.stringify(root)});importer.configuration=async()=> 'fixed-fixture-configuration';ctx.on('dispose',()=>importer.dispose());ctx.provide('probe-import',{version,health:()=>true,call:async input=>{await writeFile(${JSON.stringify(worker)},String(process.pid));const result=await importer.call(${JSON.stringify(installation)},{key:${JSON.stringify(key)},authority:${JSON.stringify(authority)},command:input.command});if(input.delayResponse)await new Promise(r=>setTimeout(r,31000));return result}})}`
  const compiled = await build({ stdin: { contents: source, resolveDir: process.cwd(), sourcefile: 'native-timeout-fixture.ts' }, mainFields: ['module', 'main'], bundle: true, platform: 'node', format: 'esm', write: false, banner: { js: "import {createRequire} from 'node:module';const require=createRequire(import.meta.url);" } })
  await writeFile(join(bundle, 'business.mjs'), compiled.outputFiles[0]!.text); await writeFile(join(bundle, 'contract.mjs'), 'export {}')
  const manifest = { id: 'probe-import', version: '1.0.0', hostApi: '5', business: 'business.mjs', contract: 'contract.mjs', pluginScope: { layer: 'business', id: 'probe-import' } }
  await writeFile(join(bundle, 'manifest.json'), JSON.stringify(manifest))
  const core = await startCore({ port: 0, credential: 'local', dataDir: join(root, 'core') })
  try {
    const base = `http://127.0.0.1:${core.port}`, headers = { authorization: 'Bearer local', 'content-type': 'application/json' }
    const applied = await fetch(base + '/api/bundles/apply', { method: 'POST', headers, body: JSON.stringify({ manifest, artifactPath: bundle }) }); assert.equal(applied.status, 200, await applied.text())
    const call = async (action: string, extra: Record<string, unknown> = {}, delayResponse = false) => { const response = await fetch(base + '/api/bundles/probe-import/call', { method: 'POST', headers, body: JSON.stringify({ command: { action, requestId, expectedAuthority: { subject: authority.subject, serviceBinding: authority.serviceBinding }, ...extra }, delayResponse }) }); return { status: response.status, body: await response.json() as any } }
    let prepared = await call('session.import.prepare', { owner, plan }); assert.equal(prepared.status, 200, JSON.stringify(prepared.body))
    for (let n = 0; prepared.body.result.stage === 'preparing' && n < 100; n++) { await new Promise(r => setTimeout(r, 25)); prepared = await call('session.import.get') }
    assert.equal(prepared.body.result.stage, 'prepared'); const child = prepared.body.result.native.sessionId; assert.notEqual(child, sourceId)
    const workerBefore = await readFile(worker, 'utf8'), started = Date.now(), timeout = await call('session.import.load', {}, true)
    assert.equal(timeout.status, 400, JSON.stringify(timeout.body)); assert.ok(Date.now() - started >= 29000)
    const pending = await call('session.import.get'); assert.equal(pending.status, 200); assert.equal(pending.body.result.native.sessionId, child); assert.equal(pending.body.result.stage, 'load-unknown')
    let recovered = pending
    for (let n = 0; recovered.body.result.stage === 'load-unknown' && n < 100; n++) { await new Promise(r => setTimeout(r, 100)); recovered = await call('session.import.get') }
    assert.equal(recovered.body.result.stage, 'loaded', JSON.stringify(recovered.body)); assert.equal(recovered.body.result.native.sessionId, child)
    assert.equal(await readFile(worker, 'utf8'), workerBefore, 'Core timeout must not replace the import worker or abort its background verification')
    const replay = await call('session.import.load'); assert.equal(replay.body.result.stage, 'loaded'); assert.equal(replay.body.result.native.sessionId, child)
    assert.equal((await readFile(launches, 'utf8')).trim().split('\n').length, 1, 'same request must not start another native load')
    assert.equal((await readFile(sourceFile)).equals(bytes), true)
  } finally { await core.close(); await rm(root, { recursive: true, force: true }) }
})

caseTest('agent-adapter-icode emits agent.chrys.bootstrap and agent.chrys.work OTLP spans with action attributes', {
  category: 'trace-contract',
  reason: 'Verifies the production agent-adapter-icode client entry point emits OTLP spans for work.bootstrap.* and work.* commands so launch-stage attribution captures create/send/open/preflight durations.',
}, async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'chrys-bootstrap-spans-')))
  const previousVersion = (globalThis as any).BUNDLE_VERSION
  ;(globalThis as any).BUNDLE_VERSION = '0.0.0-test'
  const { Context } = await import('@deepseek-ai/cordis')
  const { setupTelemetry } = await import('../../../../observability/telemetry/src/telemetry.js')
  const records: Array<import('../../../../observability/telemetry/contracts/evidence.js').TelemetryRecord> = []
  const ctx = new Context()
  const telemetry = setupTelemetry({ serviceName: 'chrys-bootstrap-spans', nodeId: 'fixture-node', emit: record => { records.push(record) } })
  telemetry.provide(ctx)
  t.after(async () => {
    await ctx.fiber.dispose()
    await telemetry.shutdown()
    ;(globalThis as any).BUNDLE_VERSION = previousVersion
    await rm(root, { recursive: true, force: true })
  })

  const configRoot = join(root, '.chrys')
  const fakeEntry = join(root, process.platform==='win32'?'icode.exe':'icode')
  await mkdir(configRoot, { recursive: true })
  await writeNativeExecutable(fakeEntry, `#!${process.execPath}
if(process.argv.includes('--version')){console.log('0.36.0');process.exit(0)}
if(process.argv.includes('self')&&process.argv.includes('python')){console.log(JSON.stringify(${JSON.stringify({version:'0.36.0',python:fakeEntry,prefix:root,config:configRoot,sessionRoot:configRoot})}));process.exit(0)}
process.exit(2)
`)

  const adapter = (await import('../../../domain/agent-adapter-icode/src/client/index.js')).default
  const dataDir = join(root, 'state', 'plugins', 'agent-adapter-icode', 'data')
  await mkdir(dataDir, { recursive: true })
  await ctx.plugin(adapter, { dataDir, lifecycle: 'installation-validation' as const })
  const native = ctx.get('agent-adapter-icode') as { call(input: unknown, callPlugin?: unknown, caller?: { componentId: string }): Promise<unknown> }

  const installation = { id: fakeEntry, entry: fakeEntry, target: fakeEntry, version: '0.36.0', configRoot }
  const preparation = {
    key: 'a'.repeat(64),
    digest: 'b'.repeat(64),
    cwd: root,
    role: 'Code',
    model: 'model-1',
    proof: { roleFingerprint: 'c'.repeat(64), modelFingerprint: 'd'.repeat(64) },
  }

  const aborted = await native.call({ command: { action: 'work.bootstrap.abort', preparation }, installation }, undefined, { componentId: 'agent-execution' })
  assert.deepEqual(aborted, { status: 'released' })

  const verified = await native.call({ command: { action: 'work.verify-binding' }, installation }, undefined, { componentId: 'agent-execution' })
  assert.deepEqual(verified, { status: 'verified' })

  await native.call({ command: { action: 'work.bootstrap.create', preparation: { ...preparation, cwd: join(root, 'missing-dir') } }, installation }, undefined, { componentId: 'agent-execution' })

  await assert.rejects(
    native.call({ command: { action: 'work.bootstrap.send', preparation, prompt: '' }, installation }, undefined, { componentId: 'agent-execution' }),
    /Invalid fixed initial preparation prompt/,
  )

  await telemetry.flush()
  const spans = records.filter(r => r.kind === 'span')
  const abortSpan = spans.find(r => r.name === 'agent.chrys.bootstrap' && r.attributes?.action === 'work.bootstrap.abort')
  assert.ok(abortSpan, `Expected agent.chrys.bootstrap span for work.bootstrap.abort, got: ${JSON.stringify(spans.map(s => ({ name: s.name, action: s.attributes?.action })))}`)
  assert.equal(abortSpan.componentId, 'agent-adapter-icode')
  assert.equal(abortSpan.status, 'ok')

  const createSpan = spans.find(r => r.name === 'agent.chrys.bootstrap' && r.attributes?.action === 'work.bootstrap.create')
  assert.ok(createSpan, 'Expected agent.chrys.bootstrap span for work.bootstrap.create')
  assert.equal(createSpan.componentId, 'agent-adapter-icode')

  const sendSpan = spans.find(r => r.name === 'agent.chrys.bootstrap' && r.attributes?.action === 'work.bootstrap.send')
  assert.ok(sendSpan, 'Expected agent.chrys.bootstrap span for work.bootstrap.send even on error')
  assert.equal(sendSpan.componentId, 'agent-adapter-icode')
  assert.equal(sendSpan.status, 'error')

  const workSpan = spans.find(r => r.name === 'agent.chrys.work' && r.attributes?.action === 'work.verify-binding')
  assert.ok(workSpan, 'Expected agent.chrys.work span for work.verify-binding')
  assert.equal(workSpan.componentId, 'agent-adapter-icode')
  assert.equal(workSpan.status, 'ok')
})

caseTest('session import admits schema-1 snapshots across versions and minimum baseline >= 0.29.2 while dropping unknown optional state fields', {
  category: 'unit',
  reason: 'Verifies ChrysSessionImports.capabilities gates by minimum baseline (>= 0.29.2) instead of a discrete app-version list, stageImportSnapshot admits schema-1 snapshots from 0.32.2/0.36.0/0.37.0 with unknown optional runtime state fields while dropping them on rewrite, and still rejects below-baseline versions, schema_version != 1, and external archive pointers fail-closed.',
}, async () => {
  const { ChrysSessionImports } = await import('../../../domain/agent-adapter-icode/src/client/session-import.js')
  const { stageImportSnapshot } = await import('../../../domain/agent-adapter-icode/src/client/import-snapshot.js')
  const root = await realpath(await mkdtemp(join(tmpdir(), 'chrys-import-schema1-')))
  const sourceRoot = join(root, 'source'), targetRoot = join(root, 'target')
  await mkdir(sourceRoot, { mode: 0o700 }); await mkdir(targetRoot, { mode: 0o700 })
  try {
    const importer = new ChrysSessionImports(join(root, 'jobs'), join(root, 'terminals'))
    const baseInstall = (version: string | undefined) => ({
      entry: '/bin/icode', target: '/bin/icode', version, method: 'external' as const, owner: 'test', environment: {},
      paths: { config: { path: root, confidence: 'verified' as const }, sessionRoot: { path: root, confidence: 'verified' as const }, python: { path: '/bin/python', confidence: 'verified' as const } },
    })
    for (const version of ['0.29.2', '0.32.2', '0.36.0', '0.37.0', '0.38.0', '1.0.0']) {
      const caps = await importer.capabilities(baseInstall(version))
      assert.equal(caps.supported, true, `Expected ${version} to be supported`)
      assert.equal(caps.minimumVersion, '0.29.2')
      assert.deepEqual(caps.schemaVersions, [1])
      assert.equal(caps.format, 'icode-session-json')
      assert.equal(caps.verification, 'icode-acp-session-load')
    }
    for (const version of ['0.29.1', '0.29.2-rc.1', '0.28.0', 'invalid', undefined]) {
      const caps = await importer.capabilities(baseInstall(version))
      assert.equal(caps.supported, false, `Expected ${String(version)} to be rejected`)
    }

    const makeSnapshot = async (appVersion: string, options: { schemaVersion?: number; extraState?: Record<string, unknown> } = {}) => {
      const sid = randomUUID()
      const file = join(sourceRoot, `${appVersion}-${sid}.json`)
      const doc = {
        meta: { schema_version: options.schemaVersion ?? 1, app_version: appVersion, session_id: sid, kind: 'chat', primary_cwd: '/source', working_dirs: [] },
        session_checkpoint_id: 'cp-1',
        state: {
          turn_counter: 1,
          messages: [{ type: 'message', role: 'user', contents: [{ type: 'text', text: `hello ${appVersion}` }] }],
          compressed_msgs: [],
          ...(options.extraState ?? {}),
        },
      }
      const bytes = Buffer.from(JSON.stringify(doc))
      await writeFile(file, bytes, { mode: 0o600 })
      return {
        plan: {
          snapshot: { path: file, metadata: { format: 'icode-session-json' as const, schemaVersion: (options.schemaVersion ?? 1) as 1, sessionId: sid, checkpoint: 'cp-1', sha256: createHash('sha256').update(bytes).digest('hex'), bytes: bytes.length, turnCounter: 1, completeness: 'saved-native-state' as const, history: 'current-saved-branch' as const } },
          source: { snapshotId: 'snap-1', streamId: 'stream-1', contributorId: 'author', deviceId: 'src-dev', cwd: '/source' },
          mapping: [{ sourceRoot: '/source', targetRoot }],
          configuration: { role: 'Code', model: 'model-1' },
        },
      }
    }

    for (const version of ['0.32.2', '0.36.0', '0.37.0']) {
      const snap = await makeSnapshot(version, {
        extraState: {
          compaction_boundary_pending: true,
          compaction_boundary_suspended: false,
          future_runtime_flag: { enabled: true },
        },
      })
      const output = join(root, `staged-${version}.json`)
      const staged = await stageImportSnapshot(snap.plan, randomUUID(), output)
      assert.equal(staged.cwd, targetRoot)
      assert.equal(staged.liveMessages, 1)
      const rewritten = JSON.parse(await readFile(output, 'utf8')) as { meta: Record<string, unknown>; state: Record<string, unknown> }
      assert.equal(rewritten.meta.schema_version, 1)
      assert.equal(rewritten.meta.app_version, version)
      assert.equal(rewritten.state.compaction_boundary_pending, undefined)
      assert.equal(rewritten.state.compaction_boundary_suspended, undefined)
      assert.equal(rewritten.state.future_runtime_flag, undefined)
    }

    const badSchema = await makeSnapshot('0.37.0', { schemaVersion: 2 })
    await assert.rejects(stageImportSnapshot(badSchema.plan, randomUUID(), join(root, 'staged-schema2.json')), /unsupported-format/)

    const externalArchive = await makeSnapshot('0.37.0', { extraState: { last_words_catalog_pointer_record_count: 1 } })
    await assert.rejects(stageImportSnapshot(externalArchive.plan, randomUUID(), join(root, 'staged-archive.json')), /unsupported-format/)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('AgentAdapterRegistry caches adapter.describe per snapshot revision, deduplicates concurrent fetches, invalidates on revision bump, and never caches errors', {
  category: 'unit',
  reason: 'Verifies revision-keyed caching, single-flight coalescing, immediate invalidation on component snapshot updates, error non-caching, and backwards-compatible uncached mode when getRevision is omitted.',
}, async () => {
  let revision: number | undefined = 1
  let describeCalls = 0
  let invokeCalls = 0
  let failDescribe = false
  let holdDescribe: (() => void) | undefined
  let describeName = 'iCode v1'

  const call = async (component: string, input: any) => {
    if (input.action === 'adapter.describe') {
      describeCalls++
      if (holdDescribe) {
        await new Promise<void>(resolve => { const release = holdDescribe!; holdDescribe = undefined; release(); setTimeout(resolve, 15) })
      }
      if (failDescribe) throw new Error('adapter describe IPC failed')
      return { id: 'chrys', toolType: 'icode', name: describeName, uiBundleId: component, actions: [] }
    }
    invokeCalls++
    return { echoed: input.command.action }
  }

  const registry = new AgentAdapterRegistry(['agent-adapter-icode'], { getRevision: () => revision })
  let gateStarted!: () => void
  const gateReached = new Promise<void>(resolve => { gateStarted = resolve })
  holdDescribe = gateStarted
  const [first, second] = await Promise.all([registry.list(call), registry.list(call)])
  await gateReached
  assert.equal(describeCalls, 1, 'concurrent fetches at the same revision must coalesce into a single IPC')
  assert.equal(first[0]?.name, 'iCode v1')
  assert.equal(second[0]?.name, 'iCode v1')

  await registry.list(call)
  const resolved = await registry.resolve(call, 'chrys')
  assert.equal(resolved.name, 'iCode v1')
  const invoked = await registry.invoke(call, 'chrys', { action: 'work.capabilities' }) as { echoed: string }
  assert.equal(invoked.echoed, 'work.capabilities')
  assert.equal(describeCalls, 1)
  assert.equal(invokeCalls, 1)

  revision = 2
  describeName = 'iCode v2'
  failDescribe = true
  await assert.rejects(registry.list(call), /adapter describe IPC failed/)
  assert.equal(describeCalls, 2)

  failDescribe = false
  const refreshed = await registry.list(call)
  assert.equal(describeCalls, 3, 'previous failure at revision 2 must not be cached')
  assert.equal(refreshed[0]?.name, 'iCode v2')
  await registry.resolve(call, 'chrys')
  assert.equal(describeCalls, 3, 'successful refresh at revision 2 is cached')

  revision = 3
  describeName = 'iCode v3-stale'
  let releaseInflight!: () => void
  const inflightGate = new Promise<void>(resolve => { releaseInflight = resolve })
  const slowCall = async (component: string, input: any) => {
    if (input.action === 'adapter.describe') {
      describeCalls++
      const capturedName = describeName
      await inflightGate
      return { id: 'chrys', toolType: 'icode', name: capturedName, uiBundleId: component, actions: [] }
    }
    return {}
  }
  const staleFetch = registry.list(slowCall)
  revision = 4
  describeName = 'iCode v4'
  releaseInflight()
  await staleFetch
  const current = await registry.list(call)
  assert.equal(current[0]?.name, 'iCode v4')

  const uncached = new AgentAdapterRegistry(['agent-adapter-icode'])
  const beforeUncached = describeCalls
  await uncached.list(call)
  await uncached.list(call)
  assert.equal(describeCalls - beforeUncached, 2)
})

caseTest('Native preparation shutdown waits for durable EOF save and rejects failed or forced exits', {category:'unit',reason:'Real owned stdio child processes flush a marker after EOF, fail explicitly or ignore EOF; only a normal exit can complete the save barrier.',timeout:10000},async()=>{
  const {StdioSession}=await import('@icode-teams/plugin-sdk/node')
  const root=await mkdtemp(join(tmpdir(),'native-save-barrier-')),script=join(root,'engine.cjs')
  try{
    await writeFile(script,`const fs=require('node:fs');require('node:readline').createInterface({input:process.stdin}).on('line',line=>{const q=JSON.parse(line);console.log(JSON.stringify({jsonrpc:'2.0',id:q.id,result:{pid:process.pid}}))}).on('close',()=>{if(process.env.EXIT_MODE==='failed')process.exit(7);if(process.env.EXIT_MODE==='timeout')setInterval(()=>{},1000);else setTimeout(()=>fs.writeFileSync(process.env.SAVED_MARKER,'saved'),50)})`)
    for(const mode of ['success','failed','timeout','unforced-timeout']){
      const rpc=new StdioSession('jsonrpc',()=>{},()=>{}),marker=join(root,mode)
      try{
        rpc.start(process.execPath,[script],root,{EXIT_MODE:mode==='unforced-timeout'?'timeout':mode,SAVED_MARKER:marker})
        const ready=await rpc.request('ready',{})
        if(mode==='success'){await rpc.closeAndSave(1000);assert.equal(await readFile(marker,'utf8'),'saved')}
        else await assert.rejects(rpc.closeAndSave(100,mode!=='unforced-timeout'),/保存退出失败/)
        if(mode==='unforced-timeout') assert.equal(process.kill(ready.pid,0),true,'graceful timeout leaves termination to the identity-checked consent handler')
        else assert.throws(()=>process.kill(ready.pid,0),/ESRCH|no such process/)
      }finally{await rpc.close()}
    }
  }finally{await rm(root,{recursive:true,force:true})}
})

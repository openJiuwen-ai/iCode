// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { caseTest, checkpoint as assert } from '../../../../engineering/testing/flow-test.js'
import { testGate } from '../../../../engineering/testing/async.js'
import { chmod, mkdir, mkdtemp, readFile, realpath, rm, symlink, utimes, writeFile } from 'node:fs/promises'
import fs from 'node:fs/promises'
import childProcess from 'node:child_process'
import { syncBuiltinESMExports } from 'node:module'
import type { TestContext } from 'node:test'
import { createHash, randomUUID } from 'node:crypto'
import { tmpdir } from 'node:os'
import { join, relative } from 'node:path'
import { pathToFileURL } from 'node:url'
import { observedTestContext } from '../../../../engineering/testing/observed-operation-flow.js'
import { importFixtureModule } from '../../../../engineering/testing/fixture-module.js'
import { isVerifiedCodexVersion } from '../../../domain/agent-adapter-codex/src/shared/verified-version.js'
import { checkedAdapterDescription } from '@icode-teams/plugin-sdk/foundation/agent-runtime/adapter'
import { savedConfiguration } from '@icode-teams/plugin-sdk/foundation/agent-runtime/configuration-contract'
import { checkedSessionImportCommand, type SessionImportReceipt } from '@icode-teams/plugin-sdk/foundation/agent-runtime/session-import'
import { checkedWorkReportSource } from '@icode-teams/plugin-sdk/foundation/agent-runtime/work-report'
import { checkedWorkInvocationRebuild } from '@icode-teams/plugin-sdk/foundation/agent-runtime'
import { packAgentAdapterCodex } from '../../../domain/agent-adapter-codex/pack.js'
import { packAgentAdapterIcode } from '../../../domain/agent-adapter-icode/pack.js'
import { codexSources } from '../../../domain/agent-adapter-codex/src/client/agent-files.js'
import { readCodexConfiguration } from '../../../domain/agent-adapter-codex/src/client/configuration.js'
import { refreshCodexMcp } from '../../../domain/agent-adapter-codex/src/client/configuration-refresh.js'
import { discoverCodex, expandCodexOverrideEntries } from '../../../domain/agent-adapter-codex/src/client/installation.js'
import { CodexNativeSessions } from '../../../domain/agent-adapter-codex/src/client/native-sessions.js'
import {
  codexSessionsRoot,
  inspectCodexRolloutFile,
  listCodexCaptureSessions,
  locateCodexRollout,
  readCodexConfigDefaults,
} from '../../../domain/agent-adapter-codex/src/client/rollout-locator.js'
import { CodexSessionExports } from '../../../domain/agent-adapter-codex/src/client/session-export.js'
import { CodexSessionImports } from '../../../domain/agent-adapter-codex/src/client/session-import.js'
import { bindCodexSessionInvocation, resolveTeamsAuthEnvironment } from '../../../domain/agent-adapter-codex/src/client/session-invocation.js'
import { codexConfigurationPort } from '../../../domain/agent-adapter-codex/src/client/ui/configuration-port.js'
import {
  adoptCodexOriginalInvocation,
  codexSavedSessionConfiguration,
  codexSavedSessionDirectory,
  codexWorkLaunch,
  previewCodexWork,
} from '../../../domain/agent-adapter-codex/src/client/work-launch.js'
import {
  buildCodexRestrictedAppServerArgs,
  CodexPreparations,
  codexTerminalReceiptPath,
  isCodexTerminalOpen,
} from '../../../domain/agent-adapter-codex/src/client/restricted-preparation.js'
import { preparationReader } from '../../../foundation/agent-execution/src/client/preparation-reader.js'
import type { CodexInstallation } from '../../../domain/agent-adapter-codex/src/shared/protocol-contract.js'

function buildSampleRollout(sessionId: string, cwd: string, model = 'deepseek-flash'): string {
  const turnId = randomUUID()
  const lines = [
    {
      timestamp: '2026-11-28T01:00:00.000Z',
      type: 'session_meta',
      payload: {
        id: sessionId,
        session_id: sessionId,
        timestamp: '2026-11-28T01:00:00.000Z',
        cwd,
        cli_version: '0.172.0',
        model_provider: 'deepseek',
        source: 'cli',
        history_mode: 'paginated',
      },
    },
    {
      timestamp: '2026-11-28T01:00:01.000Z',
      type: 'event_msg',
      payload: { type: 'task_started', turn_id: turnId },
    },
    {
      timestamp: '2026-11-28T01:00:01.100Z',
      type: 'turn_context',
      payload: { turn_id: turnId, cwd, model },
    },
    {
      timestamp: '2026-11-28T01:00:01.150Z', type: 'world_state',
      payload: { full: true, state: { model, host_skills: { body: `Preserve historical path ${cwd}` }, environments: {
        environments: { local: { cwd, status: 'available', shell: 'bash' } }, current_date: '2026-11-28', timezone: 'UTC',
        filesystem: `<filesystem><workspace_roots><root>${cwd}</root></workspace_roots><permission_profile type="managed"><file_system type="restricted"><entry access="read"><special>:root</special></entry><entry access="write"><path>${cwd}</path></entry><entry access="read"><path>${cwd}/.git</path></entry></file_system></permission_profile></filesystem>`,
      } } },
    },
    { timestamp: '2026-11-28T01:00:01.190Z', type: 'event_msg', payload: { type: 'item_completed', thread_id: sessionId, turn_id: turnId, item: { type: 'UserMessage', id: 'user-item', content: [{ type: 'text', text: 'Update hello.txt for Codex collaboration verification' }] } } },
    {
      timestamp: '2026-11-28T01:00:01.200Z',
      type: 'response_item',
      payload: {
        type: 'message',
        role: 'user',
        content: [{ type: 'input_text', text: 'Update hello.txt for Codex collaboration verification' }],
      },
    },
    {
      timestamp: '2026-11-28T01:00:02.000Z',
      type: 'response_item',
      payload: {
        type: 'message',
        role: 'assistant',
        content: [{ type: 'output_text', text: 'Updated hello.txt successfully.' }],
      },
    },
    ...[
      { type: 'Reasoning', id: 'reason-before', summary_text: [], raw_content: ['Original saved reasoning'] },
      { type: 'AgentMessage', id: 'commentary-item', content: [{ type: 'Text', text: 'Working on the saved task.' }] },
      { type: 'FileChange', id: 'saved-patch', changes: { [cwd + '/hello.txt']: { type: 'add', content: 'Original content' } }, status: 'completed' },
      { type: 'Reasoning', id: 'reason-after', summary_text: ['Check original result'], raw_content: [] },
      { type: 'CommandExecution', id: 'saved-command', command: ['cat', 'hello.txt'], cwd: 'file://' + cwd, aggregated_output: 'Original content', status: 'completed' },
    ].map(item => ({ timestamp: '2026-11-28T01:00:02.300Z', type: 'event_msg', payload: { type: 'item_completed', thread_id: sessionId, turn_id: turnId, item } })),
    { timestamp: '2026-11-28T01:00:02.400Z', type: 'event_msg', payload: { type: 'item_completed', thread_id: sessionId, turn_id: turnId, item: { type: 'AgentMessage', id: 'assistant-item', content: [{ type: 'Text', text: 'Updated hello.txt successfully.' }] } } },
    {
      timestamp: '2026-11-28T01:00:02.500Z',
      type: 'event_msg',
      payload: { type: 'task_complete', turn_id: turnId, duration_ms: 1500 },
    },
  ]
  return lines.map((line, ordinal) => JSON.stringify({ ...line, ordinal })).join('\n') + '\n'
}

const fakeCodexAppServer = `#!/usr/bin/env node
const fs = require('node:fs'), path = require('node:path')
if (process.argv.includes('--version')) { process.stdout.write('codex-cli 0.172.0\\n'); process.exit(0) }
if (!process.argv.includes('app-server')) process.exit(0)
const home = process.env.CODEX_HOME, projectionFile = path.join(home, 'fixture-projection.json')
const mode = fs.existsSync(path.join(home, 'fixture-mode')) ? fs.readFileSync(path.join(home, 'fixture-mode'), 'utf8') : 'good'
const load = () => fs.existsSync(projectionFile) ? JSON.parse(fs.readFileSync(projectionFile, 'utf8')) : {}
const locate = (dir,id) => { for(const ent of fs.readdirSync(dir,{withFileTypes:true})){const p=path.join(dir,ent.name);if(ent.isDirectory()){const hit=locate(p,id);if(hit)return hit}else if(ent.name.endsWith(id+'.jsonl'))return p} }
const rowsFor = id => fs.readFileSync(locate(path.join(home,'sessions'),id),'utf8').trim().split('\\n').map(JSON.parse)
const itemOf = item => {
 if(item.type==='UserMessage')return{id:item.id,type:'userMessage',content:item.content}
 if(item.type==='AgentMessage')return{id:item.id,type:'agentMessage',text:item.content.map(x=>x.text).join('')}
 if(item.type==='Reasoning')return{id:item.id,type:'reasoning',summary:item.summary_text,content:item.raw_content}
 if(item.type==='FileChange')return{id:item.id,type:'fileChange',changes:Object.keys(item.changes).map(path=>({path})),status:item.status}
 if(item.type==='CommandExecution')return{id:item.id,type:'commandExecution',command:item.command.join(' '),aggregatedOutput:item.aggregated_output,status:item.status}
 throw Error('Unknown fixture saved item')
}
if(mode==='blocked-page'){
 process.on('SIGTERM',()=>{fs.writeFileSync(path.join(home,'fixture-native-exited'),'SIGTERM');process.exit(0)})
 process.stdin.on('end',()=>{fs.writeFileSync(path.join(home,'fixture-native-exited'),'stdin-end');process.exit(0)})
}
let buffer=''
process.stdin.setEncoding('utf8')
process.stdin.on('data',chunk=>{buffer+=chunk;let at;while((at=buffer.indexOf('\\n'))>=0){const line=buffer.slice(0,at);buffer=buffer.slice(at+1);if(!line.trim())continue;const req=JSON.parse(line),p=req.params||{};
fs.appendFileSync(path.join(home,'fixture-requests.jsonl'),JSON.stringify({method:req.method,params:p})+'\\n')
const reply=result=>process.stdout.write(JSON.stringify({id:req.id,result})+'\\n')
if(req.method==='initialize'){reply({userAgent:'fake-codex-0.172.0'});continue}
if(req.method==='thread/resume'){
 const rows=rowsFor(p.threadId),meta=rows.find(x=>x.type==='session_meta').payload,world=rows.find(x=>x.type==='world_state')?.payload.state.environments.environments.local
 const items=rows.filter(x=>x.type==='event_msg'&&x.payload.type==='item_completed').map(x=>itemOf(x.payload.item))
 const saved=load();saved[p.threadId]={cwd:p.cwd||world?.cwd||meta.cwd,items};fs.writeFileSync(projectionFile,JSON.stringify(saved))
 if(mode==='rewrite')fs.writeFileSync(locate(path.join(home,'sessions'),p.threadId),'changed fixed history')
 reply({thread:{id:mode==='wrong-id'?'11111111-2222-4333-8444-555555555555':p.threadId,cwd:mode==='wrong-cwd'?'/wrong-native-directory':saved[p.threadId].cwd,status:{type:'idle'},updatedAt:1795918739,turns:[],historyMode:meta.history_mode}});continue
}
if(req.method==='thread/read'){const r=load()[p.threadId],rows=rowsFor(p.threadId);reply({thread:{id:p.threadId,cwd:r?.cwd||rows.find(x=>x.type==='world_state')?.payload.state.environments.environments.local.cwd||rows[0].payload.cwd,status:{type:'notLoaded'},updatedAt:1795918739,turns:[],historyMode:rows[0].payload.history_mode}});continue}
if(req.method==='thread/items/list'){const r=load()[p.threadId],all=mode==='empty'?[]:(r?.items||[]),items=mode==='missing-item'?all.slice(0,-1):mode==='wrong-text'?all.map((item,index)=>index===all.length-1?{...item,text:'changed original text'}:item):all,offset=Number(p.cursor||0),limit=p.limit||100,end=Math.min(items.length,offset+limit);let page=items.slice(offset,end),nextCursor=end<items.length?String(end):null
 if(mode==='repeated-cursor'&&offset)nextCursor=String(offset)
 if(mode==='repeated-item'&&offset)page=[items[0]]
 if(mode==='unknown-item')page=[{id:'unknown-item',type:'not-a-supported-native-item'}]
 if(mode==='oversized-frame')page=[{id:'oversized-native-item',type:'agentMessage',text:'x'.repeat(4_000_001)}]
 if(mode==='blocked-page'&&offset===1){
  fs.writeFileSync(path.join(home,'fixture-waiting-page'),String(process.pid))
  const held=setInterval(()=>{if(fs.existsSync(path.join(home,'fixture-release-page'))){clearInterval(held);reply({data:page.map(item=>({item,turnId:'saved-turn'})),nextCursor})}},10)
  continue
 }
 reply({data:page.map(item=>({item,turnId:'saved-turn'})),nextCursor});continue}
if(req.method==='thread/start'){reply({thread:{id:'11111111-2222-4333-8444-555555555555',cwd:p.cwd||process.cwd(),status:{type:'idle'},updatedAt:1795918739}});continue}
}})
`

caseTest('Codex 0.172.0 is verified and shared contracts enforce strict adapter-to-format matching', {
  category: 'unit',
  reason: 'Static contract verification for Codex version baseline and cross-adapter validation guards.',
}, async () => {
  assert.equal(isVerifiedCodexVersion('0.172.0'), true)
  assert.equal(isVerifiedCodexVersion('0.175.0'), true)
  assert.equal(isVerifiedCodexVersion('0.154.0'), false)

  const codexReport = checkedWorkReportSource({
    sessionId: randomUUID(),
    cwd: '/tmp/workspace',
    owner: { adapterId: 'codex', instanceId: randomUUID(), environment: 'local' },
  })
  assert.equal(codexReport.owner.adapterId, 'codex')

  const rebuild = checkedWorkInvocationRebuild({
    action: 'work.invocation.rebuild',
    owner: { adapterId: 'codex', instanceId: randomUUID(), environment: 'local' },
    natives: [{ sessionId: randomUUID(), cwd: '/tmp/workspace' }],
  })
  assert.equal(rebuild.owner.adapterId, 'codex')

  const sid = randomUUID()
  const basePrepare = {
    action: 'session.import.prepare',
    requestId: 'req-codex-1',
    expectedAuthority: { subject: 'u1', serviceBinding: 'https://teams.example/' },
    owner: { adapterId: 'codex', instanceId: 'inst-1', environment: 'local' },
    plan: {
      snapshot: {
        path: '/tmp/snapshot.jsonl',
        metadata: {
          format: 'codex-rollout-jsonl',
          schemaVersion: 1,
          sessionId: sid,
          checkpoint: 'c'.repeat(32),
          sha256: 'a'.repeat(64),
          bytes: 512,
          turnCounter: 1,
          completeness: 'saved-native-state',
          history: 'current-saved-branch',
        },
      },
      source: { snapshotId: 'snap-1', streamId: 'stream-1', contributorId: 'u-src', deviceId: 'dev-1', cwd: '/src/repo' },
      mapping: [{ sourceRoot: '/src/repo', targetRoot: '/dst/repo' }],
      configuration: { role: 'default', model: 'deepseek-flash' },
    },
  }
  const checked = checkedSessionImportCommand(basePrepare)
  assert.equal(checked.action, 'session.import.prepare')

  assert.throws(() => checkedSessionImportCommand({
    ...basePrepare,
    plan: {
      ...basePrepare.plan,
      snapshot: {
        ...basePrepare.plan.snapshot,
        metadata: { ...basePrepare.plan.snapshot.metadata, format: 'INVALID_FORMAT!' },
      },
    },
  }), /unsupported-format/)

  const crossFormatImporter = new CodexSessionImports('/tmp/unused-codex-data', '/tmp/unused-mgmt-data')
  await assert.rejects(
    crossFormatImporter.call({
      id: 'inst-1',
      kind: 'cli',
      entry: '/usr/bin/codex',
      target: '/usr/bin/codex',
      version: '0.172.0',
      configRoot: '/tmp/unused-codex-home',
      checkedAt: new Date().toISOString(),
      status: 'ready',
    }, {
      key: 'a'.repeat(64),
      authority: { subject: 'u1', serviceBinding: 'https://teams.example/', deviceId: 'dev-1' },
      command: {
        ...basePrepare,
        plan: {
          ...basePrepare.plan,
          snapshot: {
            ...basePrepare.plan.snapshot,
            metadata: { ...basePrepare.plan.snapshot.metadata, format: 'icode-session-json' },
          },
        },
      } as any,
    }),
    /unsupported-format/,
  )
})

caseTest('Codex rollout export, preview, work preflight and 3-stage import succeed end-to-end with strict verification', {
  category: 'unit',
  reason: 'Exercises real filesystem rollout discovery, chunked export, work launch preflight, and Codex import rewrite + app-server verification.',
  timeout: 30_000,
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'teams-codex-collab-'))
  try {
    const codexHome = join(root, 'codex-home')
    const srcCwd = join(root, 'src-repo')
    const dstCwd = join(root, 'dst-repo')
    const dataDir = join(root, 'adapter-data')
    const terminalDataDir = join(root, 'agent-mgmt-data')
    await mkdir(join(codexHome, 'sessions', '2026', '11', '28'), { recursive: true, mode: 0o700 })
    await mkdir(srcCwd, { recursive: true, mode: 0o700 })
    await mkdir(dstCwd, { recursive: true, mode: 0o700 })
    await mkdir(dataDir, { recursive: true, mode: 0o700 })
    await mkdir(terminalDataDir, { recursive: true, mode: 0o700 })

    await assert.rejects(() => readCodexConfigDefaults(codexHome), /config\.toml/)

    await writeFile(join(codexHome, 'config.toml'), 'model = "deepseek-flash"\nmodel_provider = "deepseek"\n', { mode: 0o600 })
    const defaults = await readCodexConfigDefaults(codexHome)
    assert.equal(defaults.model, 'deepseek-flash')
    assert.equal(defaults.modelProvider, 'deepseek')

    const codexBin = join(root, 'fake-codex')
    await writeFile(codexBin, fakeCodexAppServer, { mode: 0o755 })
    await chmod(codexBin, 0o755)

    const sessionId = randomUUID()
    const rolloutContent = buildSampleRollout(sessionId, srcCwd, 'deepseek-flash')
    const rolloutPath = join(codexHome, 'sessions', '2026', '11', '28', `rollout-2026-11-28T01-00-00-${sessionId}.jsonl`)
    await writeFile(rolloutPath, rolloutContent, { mode: 0o600 })

    const located = await locateCodexRollout(codexSessionsRoot(codexHome), sessionId)
    assert.equal(located, rolloutPath)

    const summary = await inspectCodexRolloutFile(rolloutPath, sessionId)
    assert.equal(summary.sessionId, sessionId)
    assert.equal(summary.cwd, srcCwd)
    assert.equal(summary.model, 'deepseek-flash')
    assert.equal(summary.turnCounter, 1)
    assert.equal(summary.messageCount, 2)
    assert.ok(summary.title?.includes('Update hello.txt'))

    const envWrappedId = randomUUID()
    const envWrappedPath = join(codexHome, 'sessions', '2026', '11', '28', `rollout-2026-11-28T01-05-00-${envWrappedId}.jsonl`)
    await writeFile(envWrappedPath, [
      JSON.stringify({ timestamp: '2026-11-28T01:05:00.000Z', type: 'session_meta', payload: { id: envWrappedId, cwd: srcCwd } }),
      JSON.stringify({ timestamp: '2026-11-28T01:05:01.000Z', type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: '<environment_context>\n  <cwd>/tmp/demo</cwd>\n</environment_context>' }] } }),
      JSON.stringify({ timestamp: '2026-11-28T01:05:02.000Z', type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: '检查订单超时重试逻辑' }] } }),
    ].join('\n') + '\n', { mode: 0o600 })
    const envWrappedSummary = await inspectCodexRolloutFile(envWrappedPath, envWrappedId)
    assert.equal(envWrappedSummary.title, '检查订单超时重试逻辑')

    const installation: CodexInstallation = {
      id: randomUUID(),
      kind: 'cli',
      entry: codexBin,
      target: codexBin,
      version: '0.172.0',
      configRoot: codexHome,
      checkedAt: new Date().toISOString(),
      status: 'ready',
    }

    const previewNew = await previewCodexWork(installation)
    assert.equal(previewNew.available, true)
    if (previewNew.available) {
      assert.equal(previewNew.configuration.model, 'deepseek-flash')
      assert.equal(previewNew.configuration.role, 'default')
    }
    const previewExisting = await previewCodexWork(installation, { sessionId, cwd: srcCwd })
    assert.equal(previewExisting.available, true)
    const dirInfo = await codexSavedSessionDirectory(installation, sessionId)
    assert.equal(dirInfo.sessionId, sessionId)
    assert.equal(dirInfo.cwd, srcCwd)
    const cfgInfo = await codexSavedSessionConfiguration(installation, { sessionId, cwd: srcCwd })
    assert.equal(cfgInfo.configuration?.model, 'deepseek-flash')

    const caps = await codexWorkLaunch(terminalDataDir, installation, { action: 'work.capabilities' }) as { status: string }
    assert.equal(caps.status, 'supported')

    const preflight = await codexWorkLaunch(terminalDataDir, installation, {
      action: 'work.preflight',
      plan: {
        contractVersion: 1,
        cwd: srcCwd,
        mode: 'resume',
        sessionId,
        configuration: { role: 'default', model: 'deepseek-flash' },
        invocationContext: JSON.stringify({ requestId: 'req-1', componentId: 'team-collaboration' }),
      },
    }) as { status: string; configurationProof?: unknown }
    assert.equal(preflight.status, 'ready')
    assert.ok(preflight.configurationProof)

    const exporter = new CodexSessionExports()
    const nativeOwner = { adapterId: 'codex', instanceId: installation.id, environment: 'local' as const }
    if (process.platform !== 'win32') {
      const sessions = codexSessionsRoot(codexHome)
      for (const [path, location] of [[sessions, 'sessions-root'], [join(sessions, '2026', '11', '28'), 'rollout-directory'], [rolloutPath, 'rollout-file']] as const) {
        await chmod(path, 0o777)
        if (path === sessions) await assert.rejects(listCodexCaptureSessions(sessions), /unsafe-path:.*Codex sessions-root/)
        await assert.rejects(exporter.call('data-platform', sessions, {
          action: 'session.export.open', sessionId, mode: 'full-stream', expectedOwner: nativeOwner,
        }, nativeOwner), (error: Error) => error.message.startsWith('unsafe-path:') && error.message.endsWith(`[Codex ${location}]`))
        await chmod(path, path === rolloutPath ? 0o600 : 0o700)
      }
      assert.ok((await listCodexCaptureSessions(sessions)).items.some(item => item.sessionId === sessionId))
    }
    const opened = await exporter.call('data-platform', codexSessionsRoot(codexHome), {
      action: 'session.export.open',
      sessionId,
      mode: 'full-stream',
      expectedOwner: nativeOwner,
    }, nativeOwner) as { handle: string }

    const chunks: Buffer[] = []
    let offset = 0
    let exportedMeta: Record<string, unknown> | undefined
    for (;;) {
      const page = await exporter.call('data-platform', '', { action: 'session.export.read', handle: opened.handle, offset }) as {
        data: string; nextOffset: number; done: boolean; metadata?: Record<string, unknown>
      }
      chunks.push(Buffer.from(page.data, 'base64'))
      offset = page.nextOffset
      if (page.done) {
        exportedMeta = page.metadata
        break
      }
    }
    await exporter.close()

    const exportedBytes = Buffer.concat(chunks)
    assert.equal(exportedBytes.toString('utf8'), rolloutContent)
    assert.equal(exportedMeta?.format, 'codex-rollout-jsonl')
    assert.equal(exportedMeta?.sha256, createHash('sha256').update(rolloutContent).digest('hex'))
    assert.equal(exportedMeta?.turnCounter, 1)

    const materializedPath = join(root, 'materialized.jsonl')
    await writeFile(materializedPath, exportedBytes, { mode: 0o600 })
    const importer = new CodexSessionImports(dataDir, terminalDataDir)
    try {
      const importCaps = await importer.capabilities(installation)
      assert.equal(importCaps.supported, true)
      assert.equal(importCaps.format, 'codex-rollout-jsonl')

      const authority = { subject: 'member-1', serviceBinding: 'https://teams.example/', deviceId: 'dev-linux-6' }
      const jobKey = createHash('sha256').update('job-codex-1').digest('hex')
      await importer.call(installation, {
        key: jobKey,
        authority,
        command: {
          action: 'session.import.prepare',
          requestId: 'fork-codex-1',
          expectedAuthority: { subject: authority.subject, serviceBinding: authority.serviceBinding },
          owner: nativeOwner,
          plan: {
            snapshot: { path: materializedPath, metadata: exportedMeta as any },
            source: { snapshotId: 'snap-1', streamId: 'stream-1', contributorId: 'owner-1', deviceId: 'dev-linux-4', cwd: srcCwd },
            mapping: [{ sourceRoot: srcCwd, targetRoot: dstCwd }],
            configuration: { role: 'default', model: 'deepseek-flash' },
          },
        },
      })

      let receipt = await importer.call(installation, {
        key: jobKey,
        authority,
        command: { action: 'session.import.get', requestId: 'fork-codex-1', expectedAuthority: { subject: authority.subject, serviceBinding: authority.serviceBinding } },
      })
      for (let i = 0; i < 40 && receipt?.stage === 'preparing'; i++) {
        await new Promise(r => setTimeout(r, 50))
        receipt = await importer.call(installation, {
          key: jobKey,
          authority,
          command: { action: 'session.import.get', requestId: 'fork-codex-1', expectedAuthority: { subject: authority.subject, serviceBinding: authority.serviceBinding } },
        })
      }
      assert.equal(receipt?.stage, 'prepared')
      assert.notEqual(receipt?.native.sessionId, sessionId)
      assert.equal(receipt?.native.cwd, dstCwd)

      await importer.call(installation, {
        key: jobKey,
        authority,
        command: { action: 'session.import.load', requestId: 'fork-codex-1', expectedAuthority: { subject: authority.subject, serviceBinding: authority.serviceBinding } },
      })
      for (let i = 0; i < 40 && receipt?.stage !== 'loaded' && receipt?.stage !== 'failed'; i++) {
        await new Promise(r => setTimeout(r, 50))
        receipt = await importer.call(installation, {
          key: jobKey,
          authority,
          command: { action: 'session.import.get', requestId: 'fork-codex-1', expectedAuthority: { subject: authority.subject, serviceBinding: authority.serviceBinding } },
        })
      }
      assert.equal(receipt?.stage, 'loaded', receipt?.diagnostic)
      assert.equal(receipt?.loadedEvidence?.kind, 'codex-app-server-thread-read')
      assert.equal(receipt?.loadedEvidence?.cwd, dstCwd)
      assert.equal(receipt?.loadedEvidence?.liveMessages, 7, 'real saved items must be restored before loaded')
      const nativeRequests = (await readFile(join(codexHome, 'fixture-requests.jsonl'), 'utf8')).trim().split('\n').map(line => JSON.parse(line))
      assert.equal(nativeRequests.filter(row => row.method === 'thread/resume').length, 1)

      const importedRollout = await locateCodexRollout(codexSessionsRoot(codexHome), receipt!.native.sessionId)
      assert.ok(importedRollout)
      const firstLine = JSON.parse((await readFile(importedRollout!, 'utf8')).split('\n')[0]!) as { payload: { id: string; cwd: string; source: string } }
      assert.equal(firstLine.payload.id, receipt!.native.sessionId)
      assert.equal(firstLine.payload.cwd, dstCwd)
      assert.equal(firstLine.payload.source, 'cli')
      const importedRows = (await readFile(importedRollout!, 'utf8')).trim().split('\n').map(line => JSON.parse(line))
      const environment = importedRows.find(row => row.type === 'world_state').payload.state.environments
      assert.equal(environment.environments.local.cwd, dstCwd)
      assert.match(environment.filesystem, new RegExp(dstCwd + '/.git'))
      assert.equal(environment.filesystem.includes(srcCwd), false)
      assert.equal(importedRows.find(row => row.type === 'world_state').payload.state.host_skills.body, `Preserve historical path ${srcCwd}`)
      assert.deepEqual(importedRows.map(row => row.ordinal), importedRows.map((_, ordinal) => ordinal))
    } finally {
      await importer.dispose()
    }
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})


async function codexImportScenario(mode: string, transform: (rows: any[], source: string) => void = () => {}) {
  const root = await mkdtemp(join(tmpdir(), 'codex-native-admission-')), home = join(root, 'codex-home'), source = join(root, 'source'), target = join(root, 'target')
  await Promise.all([home, source, target, join(home, 'sessions')].map(path => mkdir(path, { recursive: true, mode: 0o700 })))
  await writeFile(join(home, 'config.toml'), 'model="deepseek-flash"\n', { mode: 0o600 })
  await writeFile(join(home, 'fixture-mode'), mode)
  const entry = join(root, 'codex'); await writeFile(entry, fakeCodexAppServer, { mode: 0o700 })
  const sessionId = randomUUID(), rows = buildSampleRollout(sessionId, source).trim().split('\n').map(line => JSON.parse(line)); transform(rows, source)
  const bytes = Buffer.from(rows.map(row => JSON.stringify(row)).join('\n') + '\n'), snapshot = join(root, 'snapshot.jsonl'); await writeFile(snapshot, bytes, { mode: 0o600 })
  const installation = { id: 'codex-instance', kind: 'cli', status: 'ready', entry, configRoot: home, version: '0.172.0' } as CodexInstallation
  const importer = new CodexSessionImports(join(root, 'adapter'), join(root, 'terminal')), authority = { subject: 'member', serviceBinding: 'https://teams.example/', deviceId: 'recipient' }, owner = { adapterId: 'codex', instanceId: installation.id, environment: 'local' } as const
  const base = { key: createHash('sha256').update(root).digest('hex'), authority }, expectedAuthority = { subject: authority.subject, serviceBinding: authority.serviceBinding }, requestId = 'fixed-import'
  const command = { action: 'session.import.prepare', requestId, expectedAuthority, owner, plan: { snapshot: { path: snapshot, metadata: { format: 'codex-rollout-jsonl', schemaVersion: 1, sessionId, checkpoint: 'fixed', sha256: createHash('sha256').update(bytes).digest('hex'), bytes: bytes.length, turnCounter: 1, completeness: 'saved-native-state', history: 'current-saved-branch' } }, source: { snapshotId: 'fixed-snapshot', streamId: 'source-stream', contributorId: 'owner', deviceId: 'source-device', cwd: source }, mapping: [{ sourceRoot: source, targetRoot: target }], configuration: { role: 'default', model: 'deepseek-flash' } } }
  const call = (action: 'session.import.get' | 'session.import.load') => importer.call(installation, { ...base, command: { action, requestId, expectedAuthority } })
  const settle = async () => { let result = await call('session.import.get'); for (let attempt = 0; attempt < 500 && ['preparing', 'load-unknown'].includes(result?.stage ?? ''); attempt++) { await new Promise(resolve => setTimeout(resolve, 10)); result = await call('session.import.get') } return result }
  await importer.call(installation, { ...base, command: command as any })
  const prepareAnother = (suffix: string) => importer.call(installation, { ...base, key: createHash('sha256').update(root + suffix).digest('hex'), command: { ...command, requestId: suffix } as any })
  return { root, home, source, target, snapshot, bytes, call, settle, prepareAnother, stop: () => importer.dispose(), saved: async () => JSON.parse(await readFile(join(root, 'adapter', 'codex-native-imports', base.key + '.json'), 'utf8')), close: async () => { await importer.dispose(); await rm(root, { recursive: true, force: true }) } }
}

function holdCodexImportCleanup(t: TestContext) {
  t.signal.throwIfAborted();
  const gate = testGate(t, 'Codex prepared receipt before kernel-lock release');
  let receiptRead: ReturnType<typeof testGate<void>> | undefined;
  const spawn = childProcess.spawn, open = fs.open;
  let held = false, failRelease = false;
  t.mock.method(childProcess, 'spawn', ((...args: Parameters<typeof childProcess.spawn>) => {
    const child = spawn(...args);
    if (!held && Array.isArray(args[1]) && args[1].some(arg => arg.includes('codex-native-imports') && arg.includes('.json.lock'))) {
      held = true;
      const input = child.stdin;
      if (!input) throw new Error('The native lock helper must have stdin');
      const end = input.end.bind(input);
      t.mock.method(input, 'end', (() => {
        void gate.enter().then(() => { if (failRelease) child.kill(); else end(); }, () => { child.kill(); });
        return input;
      }) as typeof input.end);
    }
    return child;
  }) as typeof childProcess.spawn);
  t.mock.method(fs, 'open', async (...args: Parameters<typeof fs.open>) => {
    const file = await open(...args);
    if (String(args[0]).includes('codex-native-imports') && String(args[0]).endsWith('.json')) {
      const close = file.close.bind(file);
      file.close = async () => { await close(); const notify = receiptRead; receiptRead = undefined; if (notify) await notify.enter(); };
    }
    return file;
  });
  syncBuiltinESMExports();
  return {
    closing: gate.entered,
    nextReceiptRead: () => { receiptRead = testGate(t, 'Codex next command read'); receiptRead.release(); return receiptRead.entered; },
    release: (fail = false) => { failRelease = fail; gate.release(); },
    restore: () => { t.mock.restoreAll(); syncBuiltinESMExports(); },
  };
}

caseTest('Codex import accepts the next phase after a visible prepared receipt while cleanup is pending', {
  category: 'unit', reason: 'Pause the real kernel-lock release after the prepared receipt is readable; concurrent loads must advance once, while disposal and cleanup errors prevent a new native restore.', timeout: 20000,
}, async t => {
  for (const mode of ['load', 'capacity', 'dispose', 'cleanup-failure']) {
    const cleanup = holdCodexImportCleanup(t);
    let f: Awaited<ReturnType<typeof codexImportScenario>> | undefined;
    let loads: Promise<PromiseSettledResult<SessionImportReceipt | undefined>[]> | undefined;
    let sibling: ReturnType<typeof testGate<void>> | undefined;
    try {
      f = await codexImportScenario('good');
      await cleanup.closing;
      assert.equal((await f.call('session.import.get'))?.stage, 'prepared');
      if (mode === 'capacity') {
        sibling = testGate(t, 'second Codex import reading its snapshot');
        const originalRead = fs.readFile, snapshot = f.snapshot, gate = sibling;
        let held = false;
        t.mock.method(fs, 'readFile', (async (...args: Parameters<typeof fs.readFile>) => {
          const bytes = await originalRead(...args);
          if (!held && args[0] === snapshot) { held = true; await gate.enter(); }
          return bytes;
        }) as typeof fs.readFile);
        syncBuiltinESMExports();
        await f.prepareAnother('second-import'); await sibling.entered;
        await assert.rejects(f.prepareAnother('third-import'), /capacity-exceeded/);
      }
      const reading = cleanup.nextReceiptRead();
      loads = Promise.allSettled([f.call('session.import.load'), f.call('session.import.load')]);
      await reading;
      const stopping = mode === 'dispose' ? f.stop() : undefined;
      cleanup.release(mode === 'cleanup-failure');
      const results = await loads;
      if (stopping) await stopping;
      if (mode === 'load' || mode === 'capacity') {
        for (const result of results) {
          assert.equal(result.status, 'fulfilled');
          if (result.status === 'fulfilled') assert.ok(['load-unknown', 'loaded'].includes(result.value?.stage ?? ''));
        }
        assert.equal((await f.settle())?.stage, 'loaded');
        const requests = (await readFile(join(f.home, 'fixture-requests.jsonl'), 'utf8')).trim().split('\n').map(line => JSON.parse(line));
        assert.equal(requests.filter(row => row.method === 'thread/resume').length, 1);
      } else {
        for (const result of results) {
          assert.equal(result.status, 'rejected');
          if (result.status === 'rejected') assert.match(String(result.reason), mode === 'dispose' ? /stopping/ : /persistence failed/);
        }
        await assert.rejects(readFile(join(f.home, 'fixture-requests.jsonl'), 'utf8'), { code: 'ENOENT' });
      }
    } finally {
      try {
        cleanup.release();
        sibling?.release();
        if (loads) await loads;
        if (f) await f.close();
      } finally { cleanup.restore(); }
    }
  }
});

caseTest('Codex import uses one native restore and verifies every saved history page without replaying loaded jobs', { category: 'unit', reason: 'The fake native server reads exact staged bytes and exposes no items before official restore, then pages more than 100 real saved items including saved reasoning over the UI 2MB window; loaded/get must not restore twice.' }, async () => {
  const f = await codexImportScenario('good', rows => {
    const completed = rows.find(row => row.payload?.item?.type === 'AgentMessage')
    const completion = rows.pop()
    for (let index = 0; index < 103; index++) rows.push({ ...completed, ordinal: rows.length, payload: { ...completed.payload, item: { ...completed.payload.item, id: `saved-extra-${index}`, content: [{ type: 'Text', text: `Saved original response ${index}` }] } } })
    rows.push(completion); rows.forEach((row, ordinal) => { row.ordinal = ordinal })
  })
  try {
    assert.equal((await f.settle())?.stage, 'prepared'); await f.call('session.import.load'); const receipt = await f.settle()
    assert.equal(receipt?.stage, 'loaded', receipt?.diagnostic); assert.equal(receipt?.loadedEvidence?.liveMessages, 110); assert.equal(receipt?.loadedEvidence?.cwd, f.target)
    await f.call('session.import.load'); await f.call('session.import.get')
    const requests = (await readFile(join(f.home, 'fixture-requests.jsonl'), 'utf8')).trim().split('\n').map(line => JSON.parse(line))
    assert.equal(requests.filter(row => row.method === 'thread/resume').length, 1)
    assert.equal(requests.find(row => row.method === 'thread/resume').params.cwd, f.target)
    assert.equal(requests.filter(row => row.method === 'thread/items/list').length, 110)
    assert.ok(requests.filter(row => row.method === 'thread/items/list').every(row => row.params.limit === 1), 'import keeps each native response within the unchanged single-record transport bound')
    assert.equal(await readFile(f.snapshot, 'utf8'), f.bytes.toString(), 'original snapshot is immutable')
  } finally { await f.close() }
  const large = await codexImportScenario('good', rows => {
    rows.find(row => row.payload?.item?.id === 'reason-before').payload.item.raw_content = ['r'.repeat(2_000_001)]
  })
  try {
    assert.equal((await large.settle())?.stage, 'prepared'); await large.call('session.import.load')
    const receipt = await large.settle(); assert.equal(receipt?.stage, 'loaded', receipt?.diagnostic); assert.equal(receipt?.loadedEvidence?.liveMessages, 7)
    const requests = (await readFile(join(large.home, 'fixture-requests.jsonl'), 'utf8')).trim().split('\n').map(line => JSON.parse(line))
    assert.equal(requests.filter(row => row.method === 'thread/resume').length, 1)
    assert.equal(requests.filter(row => row.method === 'thread/items/list').length, 7)
    assert.ok(requests.filter(row => row.method === 'thread/items/list').every(row => row.params.limit === 1))
    assert.equal(await readFile(large.snapshot, 'utf8'), large.bytes.toString())
  } finally { await large.close() }
})

caseTest('Codex import never marks wrong identity, wrong cwd, empty or partial native history loaded', { category: 'unit', reason: 'Successful native metadata is not admission proof: independent server variants keep exactly the observed wrong-directory/empty-history defect and a missing saved item visible.' }, async () => {
  for (const mode of ['wrong-id', 'wrong-cwd', 'empty', 'missing-item', 'wrong-text', 'rewrite', 'repeated-cursor', 'repeated-item', 'unknown-item', 'oversized-frame']) {
    const f = await codexImportScenario(mode)
    try { assert.equal((await f.settle())?.stage, 'prepared'); await f.call('session.import.load'); const result = await f.settle(); assert.equal(result?.stage, 'failed', mode); assert.equal(result?.loadedEvidence, undefined); assert.ok(result?.diagnostic) } finally { await f.close() }
  }
})

caseTest('Codex world_state mapping rejects foreign sibling paths and unknown filesystem structures without altering history', { category: 'unit', reason: 'Runtime path mapping is boundary checked and fail-closed; malformed or unmapped executable metadata must not be copied as if it belonged to the recipient.' }, async () => {
  for (const variant of ['sibling', 'filesystem-sibling', 'unknown-node', 'malformed', 'unknown-history-mode']) {
    const f = await codexImportScenario('good', (rows, source) => {
      const env = rows.find(row => row.type === 'world_state').payload.state.environments
      if (variant === 'sibling') env.environments.local.cwd = source + '-other'
      if (variant === 'filesystem-sibling') env.filesystem = env.filesystem.replace(`<path>${source}</path>`, `<path>${source}-other</path>`)
      if (variant === 'unknown-node') env.filesystem = env.filesystem.replace('</file_system>', `<other><path>${source}</path></other></file_system>`)
      if (variant === 'unknown-history-mode') rows.find(row => row.type === 'session_meta').payload.history_mode = 'unrecognized'
      if (variant === 'malformed') env.filesystem = env.filesystem.replace('</workspace_roots>', '</wrong>')
    })
    try { const receipt = await f.settle(); assert.equal(receipt?.stage, 'failed', variant); assert.ok(receipt?.diagnostic); assert.equal(await readFile(f.snapshot, 'utf8'), f.bytes.toString()) } finally { await f.close() }
  }
})


caseTest('Codex import cancellation closes its native child and stops history paging before dispose resolves', { category: 'unit', reason: 'The real fake child holds page two until released. Adapter disposal must abort its original load, close only that child and persist failed admission without requesting page three.' }, async () => {
  const f = await codexImportScenario('blocked-page')
  let stopping: Promise<void> | undefined
  try {
    assert.equal((await f.settle())?.stage, 'prepared'); await f.call('session.import.load')
    let waiting = false
    for (let attempt = 0; attempt < 500 && !waiting; attempt++) {
      waiting = await readFile(join(f.home, 'fixture-waiting-page'), 'utf8').then(() => true, (error: NodeJS.ErrnoException) => error.code === 'ENOENT' ? false : Promise.reject(error))
      if (!waiting) await new Promise(resolve => setTimeout(resolve, 10))
    }
    assert.equal(waiting, true, 'the original native child is waiting on its second history page')
    stopping = f.stop()
    let timer: ReturnType<typeof setTimeout> | undefined
    try { assert.equal(await Promise.race([stopping.then(() => true), new Promise(resolve => { timer = setTimeout(() => resolve(false), 5000) })]), true, 'dispose must close the waiting native child instead of awaiting another RPC page') } finally { clearTimeout(timer) }
    assert.ok(await readFile(join(f.home, 'fixture-native-exited'), 'utf8'))
    const requests = (await readFile(join(f.home, 'fixture-requests.jsonl'), 'utf8')).trim().split('\n').map(line => JSON.parse(line))
    assert.equal(requests.filter(row => row.method === 'thread/resume').length, 1)
    assert.equal(requests.filter(row => row.method === 'thread/items/list').length, 2, 'no history page after cancellation')
    const saved = await f.saved(); assert.equal(saved.receipt.stage, 'failed'); assert.equal(saved.receipt.loadedEvidence, undefined); assert.ok(saved.receipt.diagnostic)
  } finally {
    await writeFile(join(f.home, 'fixture-release-page'), 'release the original held request for failed-test cleanup')
    if (stopping) await stopping
    await f.close()
  }
})

caseTest('Codex 0.172.0 enables agent layers, MCP toolsAndAuthOnly detail, MCP reload, workSessions, and adapter.launch env propagation', {
  category: 'unit',
  reason: 'Verifies semver version-gating for 0.172.0 vs 0.160.1, MCP reload support, adapter.describe workSessions flag, and CODEX_HOME + Teams auth env propagation on adapter.launch.',
  timeout: 30_000,
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'teams-codex-0172-'))
  const previousCodexHome = process.env.CODEX_HOME
  const observed = observedTestContext('codex-0172-polish')
  try {
    const codexHome = join(root, 'codex-home')
    const projectDir = join(root, 'project')
    await mkdir(join(codexHome, 'agents'), { recursive: true, mode: 0o700 })
    await mkdir(projectDir, { recursive: true, mode: 0o700 })
    await writeFile(join(codexHome, 'roles-reviewer.toml'), 'name = "custom-reviewer"\ndescription = "Overridden reviewer"\ndeveloper_instructions = "Review carefully."\n', { mode: 0o600 })
    await writeFile(join(codexHome, 'config.toml'), 'model = "deepseek-flash"\n[agents.reviewer]\ndescription = "Original"\nconfig_file = "roles-reviewer.toml"\n', { mode: 0o600 })

    const sources0172 = await codexSources({ target: { tool: 'codex', id: 'inst-1' }, root: codexHome, version: '0.172.0', roleBoundary: root })
    assert.equal(sources0172.roles[0]?.name, 'custom-reviewer')
    assert.equal(sources0172.roles[0]?.description, 'Overridden reviewer')
    const sources0160 = await codexSources({ target: { tool: 'codex', id: 'inst-1' }, root: codexHome, version: '0.160.1', roleBoundary: root })
    assert.equal(sources0160.roles[0]?.name, 'reviewer')
    assert.equal(sources0160.roles[0]?.description, 'Original')

    const change = savedConfiguration({ tool: 'codex', instance: 'inst-1', scope: 'user' }, 'mcp', 'rev-0172')
    const reloadCalls: Array<[string, unknown]> = []
    const reloadResult = await refreshCodexMcp(change, '0.172.0', [{
      sessions: ['thread-0172'],
      engineVersion: '0.172.0',
      request: async (method, params) => {
        reloadCalls.push([method, params])
        return method === 'mcpServerStatus/list' ? { data: [], nextCursor: null } : {}
      },
    }])
    assert.equal(reloadResult.state, 'pending')
    assert.deepEqual(reloadCalls.map(entry => entry[0]), ['config/mcpServer/reload', 'mcpServerStatus/list'])

    const reqLog = join(root, 'rpc-log.jsonl')
    const entry = join(root, process.platform === 'win32' ? 'codex.exe' : 'codex')
    const fakeServer = `#!/usr/bin/env node
const fs = require('node:fs')
if (process.argv.includes('--version')) { process.stdout.write('codex-cli 0.172.0\\n'); process.exit(0) }
let buf = ''
process.stdin.setEncoding('utf8')
process.stdin.on('data', chunk => {
  buf += chunk
  let at
  while ((at = buf.indexOf('\\n')) >= 0) {
    const line = buf.slice(0, at); buf = buf.slice(at + 1)
    if (!line.trim()) continue
    const req = JSON.parse(line)
    fs.appendFileSync(${JSON.stringify(reqLog)}, JSON.stringify({ method: req.method, params: req.params }) + '\\n')
    const reply = result => process.stdout.write(JSON.stringify({ id: req.id, result }) + '\\n')
    if (req.method === 'initialize') reply({ userAgent: 'fake-codex-0.172.0' })
    else if (req.method === 'account/read') reply({ requiresOpenaiAuth: false })
    else if (req.method === 'config/read') reply({ config: { model: 'deepseek-flash' }, layers: [{ name: { type: 'user', file: ${JSON.stringify(join(codexHome, 'config.toml'))} }, config: {}, version: '1' }] })
    else if (req.method === 'mcpServerStatus/list') reply({ data: [{ name: 'srv', tools: { ping: {} } }], nextCursor: null })
  }
})
`
    await writeFile(entry, fakeServer, { mode: 0o755 })
    await chmod(entry, 0o755)
    await readCodexConfiguration(entry, codexHome, 'mcp', projectDir, '0.172.0')
    await readCodexConfiguration(entry, codexHome, 'mcp', projectDir, '0.160.1')
    const mcpCalls = (await readFile(reqLog, 'utf8')).trim().split('\n').map(line => JSON.parse(line)).filter(row => row.method === 'mcpServerStatus/list')
    assert.equal(mcpCalls.length, 2)
    assert.equal(mcpCalls[0].params.detail, 'toolsAndAuthOnly')
    assert.equal(mcpCalls[1].params.detail, undefined)

    process.env.CODEX_HOME = codexHome
    const artifact = await packAgentAdapterCodex('1.0.0-test', join(root, 'artifact.json'))
    const modPath = join(root, 'business.mjs')
    await writeFile(modPath, artifact.files['business.js'])
    await observed.context.plugin((await importFixtureModule(pathToFileURL(modPath).href)).default, { dataDir: join(root, 'adapter-state') })
    const service = observed.context.get('agent-adapter-codex') as { call(input: unknown, callPlugin?: unknown): Promise<any> }

    const described = checkedAdapterDescription(await service.call({ action: 'adapter.describe' }), 'agent-adapter-codex')
    assert.equal(described.workSessions, true)

    const installation: CodexInstallation = {
      id: randomUUID(),
      kind: 'cli',
      entry,
      target: await realpath(entry),
      version: '0.172.0',
      configRoot: await realpath(codexHome),
      checkedAt: new Date().toISOString(),
      status: 'ready',
    }
    const callPlugin = async (componentId: string, command: Record<string, unknown>) => {
      if (componentId === 'auth-management' && command.action === 'resolve-env') {
        return { env: { ICODE_TEAMS_AUTH_MODE: 'token', ICODE_TEAMS_API_ORIGIN: 'https://teams.example' } }
      }
      throw new Error(`Unexpected peer call ${componentId}`)
    }
    const launched = await service.call({ command: { action: 'adapter.launch' }, installation }, callPlugin)
    assert.equal(launched.invocation.command, entry)
    assert.equal(launched.invocation.environment.CODEX_HOME, installation.configRoot)
    assert.equal(launched.invocation.environment.ICODE_TEAMS_AUTH_MODE, 'token')
    assert.equal(launched.invocation.environment.ICODE_TEAMS_API_ORIGIN, 'https://teams.example')

    await service.call({ command: { action: 'agent.files.list', target: { tool: 'codex', id: installation.id }, cwd: projectDir }, installation })
    const allCalls = (await readFile(reqLog, 'utf8')).trim().split('\n').map(line => JSON.parse(line))
    assert.ok(allCalls.some(row => row.method === 'config/read' && row.params?.includeLayers === true), '0.172.0 must query native agent layers')
  } finally {
    await observed.context.fiber.dispose()
    if (previousCodexHome === undefined) delete process.env.CODEX_HOME
    else process.env.CODEX_HOME = previousCodexHome
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('Codex work launch verifies builtin Skills on disk and rejects missing, symlinked, tampered, or config.toml-disabled Skills', {
  category: 'unit',
  reason: 'Real filesystem and TOML checks ensure work.preflight and work.start verify builtin skill integrity via verifyBuiltinSkillPin, reject symlinks and tampered content, and resolve relative [[skills.config]] paths against configRoot.',
}, async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'teams-codex-skills-')))
  const savedHome = process.env.HOME
  const savedUserProfile = process.env.USERPROFILE
  try {
    const fakeHome = join(root, 'home')
    const codexHome = join(root, 'codex-home')
    const workDir = join(root, 'repo')
    const dataDir = join(root, 'data')
    await Promise.all([fakeHome, codexHome, workDir, dataDir].map(dir => mkdir(dir, { recursive: true, mode: 0o700 })))
    process.env.HOME = fakeHome
    process.env.USERPROFILE = fakeHome
    await writeFile(join(codexHome, 'config.toml'), 'model = "deepseek-flash"\n', { mode: 0o600 })

    const codexBin = join(root, 'fake-codex')
    await writeFile(codexBin, fakeCodexAppServer, { mode: 0o755 })
    await chmod(codexBin, 0o755)
    const installation: CodexInstallation = {
      id: randomUUID(),
      kind: 'cli',
      entry: codexBin,
      target: codexBin,
      version: '0.172.0',
      configRoot: codexHome,
      checkedAt: new Date().toISOString(),
      status: 'ready',
    }
    const skillDir = join(fakeHome, '.agents', 'skills', 'teams-collaboration')
    const skillMd = join(skillDir, 'SKILL.md')
    const skillBody = '# Teams Collaboration\n'
    const skillSha = createHash('sha256').update(skillBody).digest('hex')
    const artifactSha = 'a'.repeat(64)
    const files = [{ path: 'SKILL.md', sha256: skillSha, executable: false }]
    const pin = {
      componentId: 'skill-teams-collaboration',
      version: '1.0.0',
      name: 'teams-collaboration',
      sha256: artifactSha,
      directory: skillDir,
      files,
      contentSha256: skillSha,
    }
    const writeValidSkill = async () => {
      await rm(skillDir, { recursive: true, force: true })
      await mkdir(skillDir, { recursive: true, mode: 0o700 })
      await writeFile(skillMd, skillBody, { mode: 0o600 })
      await writeFile(join(skillDir, '.teams-builtin-skill.json'), JSON.stringify({
        owner: '1'.repeat(64),
        serviceOrigin: 'local',
        schemaVersion: 1,
        componentId: pin.componentId,
        version: pin.version,
        sha256: pin.sha256,
        files,
      }), { mode: 0o600 })
    }
    const basePlan = {
      contractVersion: 1 as const,
      cwd: workDir,
      mode: 'new' as const,
      configuration: { role: 'default', model: 'deepseek-flash' },
      invocationContext: JSON.stringify({ requestId: 'req-skill-1', componentId: 'team-collaboration' }),
      builtinSkills: [pin],
    }

    const missingPreflight = await codexWorkLaunch(dataDir, installation, { action: 'work.preflight', plan: basePlan }) as { status: string; code?: string }
    assert.equal(missingPreflight.status, 'configuration-unavailable')
    assert.equal(missingPreflight.code, 'skill-unavailable')
    const missingStart = await codexWorkLaunch(dataDir, installation, { action: 'work.start', plan: basePlan }) as { status: string; code?: string }
    assert.equal(missingStart.status, 'blocked')
    assert.equal(missingStart.code, 'skill-unavailable')

    await writeValidSkill()
    await writeFile(join(codexHome, 'config.toml'), 'model = "deepseek-flash"\n\n[[skills.config]]\nname = "teams-collaboration"\nenabled = false\n', { mode: 0o600 })
    const disabledByName = await codexWorkLaunch(dataDir, installation, { action: 'work.preflight', plan: basePlan }) as { status: string; code?: string }
    assert.equal(disabledByName.status, 'configuration-unavailable')
    assert.equal(disabledByName.code, 'skill-unavailable')
    const disabledStart = await codexWorkLaunch(dataDir, installation, { action: 'work.start', plan: basePlan }) as { status: string; code?: string }
    assert.equal(disabledStart.status, 'blocked')
    assert.equal(disabledStart.code, 'skill-unavailable')

    await writeFile(join(codexHome, 'config.toml'), `model = "deepseek-flash"\n\n[[skills.config]]\npath = ${JSON.stringify(skillMd)}\nenabled = false\n`, { mode: 0o600 })
    const disabledByPath = await codexWorkLaunch(dataDir, installation, { action: 'work.preflight', plan: basePlan }) as { status: string; code?: string }
    assert.equal(disabledByPath.status, 'configuration-unavailable')
    assert.equal(disabledByPath.code, 'skill-unavailable')

    const relativeSkillPath = relative(codexHome, skillMd)
    await writeFile(join(codexHome, 'config.toml'), `model = "deepseek-flash"\n\n[[skills.config]]\npath = ${JSON.stringify(relativeSkillPath)}\nenabled = false\n`, { mode: 0o600 })
    const disabledByRelPath = await codexWorkLaunch(dataDir, installation, { action: 'work.preflight', plan: basePlan }) as { status: string; code?: string }
    assert.equal(disabledByRelPath.status, 'configuration-unavailable')
    assert.equal(disabledByRelPath.code, 'skill-unavailable')

    await writeFile(join(codexHome, 'config.toml'), 'model = "deepseek-flash"\n\n[[skills.config]]\nname = "teams-collaboration"\nenabled = true\n', { mode: 0o600 })
    const readyPreflight = await codexWorkLaunch(dataDir, installation, { action: 'work.preflight', plan: basePlan }) as { status: string; builtinSkills?: Array<{ name: string; discovery: string; reading: string }> }
    assert.equal(readyPreflight.status, 'ready')
    assert.equal(readyPreflight.builtinSkills?.[0]?.discovery, 'verified')
    assert.equal(readyPreflight.builtinSkills?.[0]?.reading, 'unverified')

    await writeFile(skillMd, '# Tampered Teams Collaboration\n', { mode: 0o600 })
    const tamperedPreflight = await codexWorkLaunch(dataDir, installation, { action: 'work.preflight', plan: basePlan }) as { status: string; code?: string; error?: string }
    assert.equal(tamperedPreflight.status, 'configuration-unavailable')
    assert.equal(tamperedPreflight.code, 'skill-unavailable')
    assert.match(tamperedPreflight.error ?? '', /完整性校验失败/)

    await writeValidSkill()
    const externalFile = join(root, 'external-skill.md')
    await writeFile(externalFile, skillBody, { mode: 0o600 })
    await rm(skillMd)
    await symlink(externalFile, skillMd)
    const symlinkFilePreflight = await codexWorkLaunch(dataDir, installation, { action: 'work.preflight', plan: basePlan }) as { status: string; code?: string; error?: string }
    assert.equal(symlinkFilePreflight.status, 'configuration-unavailable')
    assert.equal(symlinkFilePreflight.code, 'skill-unavailable')
    assert.match(symlinkFilePreflight.error ?? '', /符号链接/)

    const externalDir = join(root, 'external-skill-dir')
    await mkdir(externalDir, { recursive: true, mode: 0o700 })
    await writeFile(join(externalDir, 'SKILL.md'), skillBody, { mode: 0o600 })
    await rm(skillDir, { recursive: true, force: true })
    await symlink(externalDir, skillDir)
    const symlinkDirPreflight = await codexWorkLaunch(dataDir, installation, { action: 'work.preflight', plan: basePlan }) as { status: string; code?: string; error?: string }
    assert.equal(symlinkDirPreflight.status, 'configuration-unavailable')
    assert.equal(symlinkDirPreflight.code, 'skill-unavailable')
    assert.match(symlinkDirPreflight.error ?? '', /符号链接/)
  } finally {
    if (savedHome === undefined) delete process.env.HOME
    else process.env.HOME = savedHome
    if (savedUserProfile === undefined) delete process.env.USERPROFILE
    else process.env.USERPROFILE = savedUserProfile
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('Codex headless Linux work.start, work.session.resume, and session.import.open return manual-required instructions with saved model and invocation context', {
  category: 'unit',
  reason: 'On headless Linux (no DISPLAY/WAYLAND_DISPLAY), startLocalTerminal returns manual launch instructions; Codex work.start, work.session.resume, and session.import.open must report manual-required accurately rather than falsely claiming a terminal started or resumed.',
  timeout: 30_000,
}, async () => {
  if (process.platform !== 'linux') return
  const root = await mkdtemp(join(tmpdir(), 'teams-codex-headless-'))
  const savedDisplay = process.env.DISPLAY
  const savedWayland = process.env.WAYLAND_DISPLAY
  try {
    delete process.env.DISPLAY
    delete process.env.WAYLAND_DISPLAY
    const codexHome = join(root, 'codex-home')
    const srcCwd = join(root, 'src-repo')
    const dstCwd = join(root, 'dst-repo')
    const dataDir = join(root, 'adapter-data')
    const terminalDataDir = join(root, 'terminal-data')
    await Promise.all([
      mkdir(join(codexHome, 'sessions', '2026', '11', '28'), { recursive: true, mode: 0o700 }),
      mkdir(srcCwd, { recursive: true, mode: 0o700 }),
      mkdir(dstCwd, { recursive: true, mode: 0o700 }),
      mkdir(dataDir, { recursive: true, mode: 0o700 }),
      mkdir(terminalDataDir, { recursive: true, mode: 0o700 }),
    ])
    await writeFile(join(codexHome, 'config.toml'), 'model = "default-config-model"\n', { mode: 0o600 })
    const codexBin = join(root, 'fake-codex')
    await writeFile(codexBin, fakeCodexAppServer, { mode: 0o755 })
    await chmod(codexBin, 0o755)
    const installation: CodexInstallation = {
      id: randomUUID(),
      kind: 'cli',
      entry: codexBin,
      target: codexBin,
      version: '0.172.0',
      configRoot: codexHome,
      checkedAt: new Date().toISOString(),
      status: 'ready',
    }
    const existingSessionId = randomUUID()
    const rolloutContent = buildSampleRollout(existingSessionId, srcCwd, 'saved-rollout-model')
    await writeFile(join(codexHome, 'sessions', '2026', '11', '28', `rollout-2026-11-28T01-00-00-${existingSessionId}.jsonl`), rolloutContent, { mode: 0o600 })

    const boundContext = {
      contractVersion: 1 as const,
      componentId: 'team-collaboration',
      scope: { projectId: 'proj-1' },
      authority: { subject: 'user-1', serviceBindingId: 'sha256:' + 'c'.repeat(64) },
      source: { sessionId: existingSessionId, cwd: srcCwd, owner: { adapterId: 'codex', instanceId: installation.id, environment: 'local' as const } },
      locator: { requestId: 'req-headless-1', componentId: 'team-collaboration' },
    }
    const started = await codexWorkLaunch(terminalDataDir, installation, {
      action: 'work.start',
      plan: {
        contractVersion: 1,
        cwd: srcCwd,
        mode: 'resume',
        sessionId: existingSessionId,
        configuration: { role: 'default', model: 'saved-rollout-model' },
        cliCommand: join(root, 'teams-cli'),
        invocationContext: JSON.stringify(boundContext),
      },
    }) as { status: string; terminalStatus?: string; handoff: { kind: string; message: string; instructions?: string } }
    assert.equal(started.status, 'requested')
    assert.equal(started.terminalStatus, undefined)
    assert.equal(started.handoff.kind, 'manual-required')
    assert.match(started.handoff.message, /Codex/)
    assert.ok(started.handoff.instructions?.includes('ICODE_TEAMS_CLI='))
    assert.ok(started.handoff.instructions?.includes('ICODE_TEAMS_WORK_CONTEXT='))
    assert.ok(started.handoff.instructions?.includes('ICODE_TEAMS_INVOCATION_CONTEXT='))
    assert.ok(started.handoff.instructions?.includes('CODEX_HOME='))

    const resumed = await codexWorkLaunch(terminalDataDir, installation, {
      action: 'work.session.resume',
      native: { adapterId: 'codex', instanceId: installation.id, environment: 'local', sessionId: existingSessionId, cwd: srcCwd },
    }) as { status: string; message: string; instructions?: string }
    assert.equal(resumed.status, 'manual-required')
    assert.match(resumed.message, /Codex/)
    assert.ok(resumed.instructions?.includes('saved-rollout-model'), 'resume must use saved rollout model instead of defaults.model')
    assert.equal(resumed.instructions?.includes('default-config-model'), false)

    const snapshotPath = join(root, 'snapshot.jsonl')
    const snapshotBytes = Buffer.from(rolloutContent, 'utf8')
    await writeFile(snapshotPath, snapshotBytes, { mode: 0o600 })
    const importer = new CodexSessionImports(dataDir, terminalDataDir)
    try {
      const authority = { subject: 'member-1', serviceBinding: 'https://teams.example/', deviceId: 'dev-headless' }
      const expectedAuthority = { subject: authority.subject, serviceBinding: authority.serviceBinding }
      const jobKey = createHash('sha256').update('headless-open-job').digest('hex')
      await importer.call(installation, {
        key: jobKey,
        authority,
        command: {
          action: 'session.import.prepare',
          requestId: 'req-headless-open',
          expectedAuthority,
          owner: { adapterId: 'codex', instanceId: installation.id, environment: 'local' },
          plan: {
            snapshot: {
              path: snapshotPath,
              metadata: {
                format: 'codex-rollout-jsonl',
                schemaVersion: 1,
                sessionId: existingSessionId,
                checkpoint: createHash('sha256').update(snapshotBytes).digest('hex').slice(0, 32),
                sha256: createHash('sha256').update(snapshotBytes).digest('hex'),
                bytes: snapshotBytes.byteLength,
                turnCounter: 1,
                completeness: 'saved-native-state',
                history: 'current-saved-branch',
              },
            },
            source: { snapshotId: 'snap-h', streamId: 'stream-h', contributorId: 'owner-h', deviceId: 'dev-src', cwd: srcCwd },
            mapping: [{ sourceRoot: srcCwd, targetRoot: dstCwd }],
            configuration: { role: 'default', model: 'saved-rollout-model' },
          },
        },
      })
      let receipt = await importer.call(installation, { key: jobKey, authority, command: { action: 'session.import.get', requestId: 'req-headless-open', expectedAuthority } })
      for (let i = 0; i < 40 && receipt?.stage === 'preparing'; i++) {
        await new Promise(r => setTimeout(r, 25))
        receipt = await importer.call(installation, { key: jobKey, authority, command: { action: 'session.import.get', requestId: 'req-headless-open', expectedAuthority } })
      }
      assert.equal(receipt?.stage, 'prepared')
      await importer.call(installation, { key: jobKey, authority, command: { action: 'session.import.load', requestId: 'req-headless-open', expectedAuthority } })
      for (let i = 0; i < 40 && receipt?.stage !== 'loaded' && receipt?.stage !== 'failed'; i++) {
        await new Promise(r => setTimeout(r, 25))
        receipt = await importer.call(installation, { key: jobKey, authority, command: { action: 'session.import.get', requestId: 'req-headless-open', expectedAuthority } })
      }
      assert.equal(receipt?.stage, 'loaded', receipt?.diagnostic)

      const opened = await importer.call(installation, { key: jobKey, authority, command: { action: 'session.import.open', requestId: 'req-headless-open', expectedAuthority } })
      assert.equal(opened?.stage, 'loaded')
      const terminal = opened?.terminal as unknown as { status: string; message?: string; instructions?: string }
      assert.equal(terminal?.status, 'manual-required')
      assert.match(terminal?.message ?? '', /Codex/)
      assert.ok(terminal?.instructions?.includes(opened!.native.sessionId))
    } finally {
      await importer.dispose()
    }
  } finally {
    if (savedDisplay === undefined) delete process.env.DISPLAY
    else process.env.DISPLAY = savedDisplay
    if (savedWayland === undefined) delete process.env.WAYLAND_DISPLAY
    else process.env.WAYLAND_DISPLAY = savedWayland
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('Codex Linux discovery supports version-manager directories and ICODE_CODEX_COMMAND override', {
  category: 'unit',
  reason: 'Verifies Linux CLI discovery scans nvm/volta version-manager paths beyond PATH, prioritizes validated ICODE_CODEX_COMMAND overrides, and rejects relative override paths.',
}, async () => {
  if (process.platform !== 'linux') return
  const root = await mkdtemp(join(tmpdir(), 'teams-codex-linux-discover-'))
  const saved = {
    PATH: process.env.PATH,
    HOME: process.env.HOME,
    NVM_DIR: process.env.NVM_DIR,
    ICODE_CODEX_COMMAND: process.env.ICODE_CODEX_COMMAND,
  }
  try {
    const fakeHome = join(root, 'home')
    const nvmBin = join(fakeHome, '.nvm', 'versions', 'node', 'v22.14.0', 'bin')
    const voltaBin = join(fakeHome, '.volta', 'bin')
    const customDir = join(root, 'custom')
    await Promise.all([nvmBin, voltaBin, customDir].map(dir => mkdir(dir, { recursive: true, mode: 0o700 })))

    const nvmCodex = join(nvmBin, 'codex')
    const voltaCodex = join(voltaBin, 'codex')
    const customCodex = join(customDir, 'codex-override')
    await writeFile(nvmCodex, '#!/bin/sh\necho codex-cli 0.172.0\n', { mode: 0o755 })
    await writeFile(voltaCodex, '#!/bin/sh\necho codex-cli 0.172.0\n', { mode: 0o755 })
    await writeFile(customCodex, '#!/bin/sh\necho codex-cli 0.172.0\n', { mode: 0o755 })

    process.env.PATH = ''
    process.env.HOME = fakeHome
    process.env.NVM_DIR = join(fakeHome, '.nvm')
    delete process.env.ICODE_CODEX_COMMAND

    const foundVersionManagers = await discoverCodex()
    assert.ok(foundVersionManagers.some(item => item.entry === voltaCodex), 'must discover ~/.volta/bin/codex')
    assert.ok(foundVersionManagers.some(item => item.entry === nvmCodex), 'must discover ~/.nvm/versions/node/*/bin/codex')

    process.env.ICODE_CODEX_COMMAND = customCodex
    const foundOverride = await discoverCodex()
    assert.deepEqual(foundOverride.map(item => item.entry), [customCodex], 'ICODE_CODEX_COMMAND must search ONLY the explicit override without scanning PATH or version managers')

    process.env.ICODE_CODEX_COMMAND = join(root, 'missing-codex-binary')
    const foundMissingOverride = await discoverCodex()
    assert.deepEqual(foundMissingOverride, [], 'Missing ICODE_CODEX_COMMAND must return empty candidates instead of silently falling back to PATH/version managers')

    process.env.ICODE_CODEX_COMMAND = './relative/codex'
    await assert.rejects(() => discoverCodex(), /ICODE_CODEX_COMMAND path must be absolute/)
  } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('Codex native sessions preserve per-file fileChange diffs when turn/diff/updated arrives', {
  category: 'unit',
  reason: 'Verifies turn/diff/updated does not overwrite richer per-file fileChange diffs while still providing a fallback aggregate diff when no fileChange items were emitted.',
  timeout: 15_000,
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'teams-codex-diff-'))
  try {
    const codexHome = join(root, 'codex-home')
    const cwd = join(root, 'repo')
    await mkdir(codexHome, { recursive: true, mode: 0o700 })
    await mkdir(cwd, { recursive: true, mode: 0o700 })
    const entry = join(root, 'fake-codex-diff')
    const serverScript = `#!/usr/bin/env node
let buf = '', seq = 0
process.stdin.setEncoding('utf8')
process.stdin.on('data', chunk => {
  buf += chunk
  let at
  while ((at = buf.indexOf('\\n')) >= 0) {
    const line = buf.slice(0, at); buf = buf.slice(at + 1)
    if (!line.trim()) continue
    const req = JSON.parse(line), p = req.params || {}
    const send = msg => process.stdout.write(JSON.stringify(msg) + '\\n')
    if (req.method === 'initialize') { send({ id: req.id, result: { userAgent: 'fake' } }); continue }
    if (req.method === 'thread/start') {
      const id = '00000000-0000-4000-8000-00000000000' + (++seq)
      send({ id: req.id, result: { thread: { id, cwd: p.cwd, status: { type: 'idle' }, updatedAt: 1795918739 } } })
      continue
    }
    if (req.method === 'turn/start') {
      const turnId = 'turn-' + seq
      send({ id: req.id, result: { turn: { id: turnId } } })
      const text = p.input?.[0]?.text || ''
      setTimeout(() => {
        if (text === 'with-file-change') {
          send({ method: 'item/completed', params: { threadId: p.threadId, item: { id: 'fc-1', type: 'fileChange', status: 'completed', changes: [{ path: 'src/a.ts', diff: '+a' }, { path: 'src/b.ts', diff: '+b' }] } } })
        }
        send({ method: 'turn/diff/updated', params: { threadId: p.threadId, diff: '--- aggregate\\n+++ aggregate\\n+all' } })
        send({ method: 'turn/completed', params: { threadId: p.threadId, turn: { id: turnId, status: 'completed' } } })
      }, 15)
    }
  }
})
`
    await writeFile(entry, serverScript, { mode: 0o755 })
    await chmod(entry, 0o755)
    const native = new CodexNativeSessions({ entry, configRoot: codexHome, version: '0.172.0' })
    try {
      const first = await native.call({ action: 'native.create', cwd })
      await native.call({ action: 'native.send', sessionId: first.session.id, message: 'with-file-change' })
      for (let i = 0; i < 40 && (await native.call({ action: 'native.read', sessionId: first.session.id })).session.status === 'active'; i++) {
        await new Promise(r => setTimeout(r, 15))
      }
      const firstChanges = await native.call({ action: 'native.changes', sessionId: first.session.id })
      assert.deepEqual(firstChanges.changes.map((c: { path: string }) => c.path), ['src/a.ts', 'src/b.ts'])

      const second = await native.call({ action: 'native.create', cwd })
      await native.call({ action: 'native.send', sessionId: second.session.id, message: 'aggregate-only' })
      for (let i = 0; i < 40 && (await native.call({ action: 'native.read', sessionId: second.session.id })).session.status === 'active'; i++) {
        await new Promise(r => setTimeout(r, 15))
      }
      const secondChanges = await native.call({ action: 'native.changes', sessionId: second.session.id })
      assert.deepEqual(secondChanges.changes.map((c: { path: string }) => c.path), ['本轮原生差异'])
    } finally {
      await native.dispose()
    }
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('Codex session.import maps Windows source workspace & world_state paths onto POSIX target roots', {
  category: 'unit',
  reason: 'Cross-OS Codex session sharing (e.g., Windows owner sharing to Linux/macOS member) emits Windows drive paths in rollout session_meta/turn_context/world_state; CodexSessionImports must map them via win32 path semantics onto the receiver root and still reject unmapped Windows paths.',
  timeout: 30000,
}, async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'teams-codex-cross-os-')))
  try {
    const codexHome = join(root, '.codex')
    const dataDir = join(root, 'data')
    const terminalDataDir = join(root, 'terminal-data')
    const dstCwd = join(root, 'member-repo')
    await mkdir(codexHome, { recursive: true, mode: 0o700 })
    await mkdir(dataDir, { recursive: true, mode: 0o700 })
    await mkdir(terminalDataDir, { recursive: true, mode: 0o700 })
    await mkdir(dstCwd, { recursive: true, mode: 0o700 })
    const subDir = join(dstCwd, 'packages', 'app')
    await mkdir(subDir, { recursive: true, mode: 0o700 })
    await writeFile(join(codexHome, 'config.toml'), 'model = "deepseek-flash"\n')
    const fakeEntry = join(root, 'fake-codex')
    await writeFile(fakeEntry, fakeCodexAppServer, { mode: 0o755 })
    await chmod(fakeEntry, 0o755)
    const installation: CodexInstallation = {
      id: randomUUID(),
      kind: 'cli',
      entry: fakeEntry,
      target: fakeEntry,
      version: '0.174.0',
      configRoot: codexHome,
      checkedAt: new Date().toISOString(),
      status: 'ready',
    }
    const winRoot = 'C:\\Users\\alice\\repos\\demo'
    const winSub = 'C:\\Users\\alice\\repos\\demo\\packages\\app'
    const sourceSid = '019a0000-0000-7000-8000-0000000000aa'
    const rolloutLines = [
      buildSampleRollout(sourceSid, winRoot, 'deepseek-flash').trimEnd(),
      JSON.stringify({
        timestamp: '2026-10-20T00:00:01Z',
        type: 'turn_context',
        payload: {
          cwd: winSub,
          model: 'deepseek-flash',
        },
      }),
      JSON.stringify({
        timestamp: '2026-10-20T00:00:02Z',
        type: 'world_state',
        payload: {
          full: true,
          state: {
            environments: {
              environments: { local: { cwd: winRoot, status: 'active', shell: 'pwsh' } },
              filesystem: `<filesystem><workspace_roots><root>${winRoot}</root></workspace_roots><permission_profile type="default"><file_system type="default"><entry access="write"><path>${winSub}</path></entry></file_system></permission_profile></filesystem>`,
            },
          },
        },
      }),
    ].join('\n') + '\n'
    const snapshotPath = join(root, 'win-snapshot.jsonl')
    const snapshotBytes = Buffer.from(rolloutLines, 'utf8')
    await writeFile(snapshotPath, snapshotBytes, { mode: 0o600 })

    const importer = new CodexSessionImports(dataDir, terminalDataDir)
    const authority = { subject: 'member-linux', serviceBinding: 'https://teams.example/', deviceId: 'dev-linux' }
    const expectedAuthority = { subject: authority.subject, serviceBinding: authority.serviceBinding }
    const jobKey = createHash('sha256').update('cross-os-win-to-posix').digest('hex')
    await importer.call(installation, {
      key: jobKey,
      authority,
      command: {
        action: 'session.import.prepare',
        requestId: 'req-cross-os',
        expectedAuthority,
        owner: { adapterId: 'codex', instanceId: installation.id, environment: 'local' },
        plan: {
          snapshot: {
            path: snapshotPath,
            metadata: {
              format: 'codex-rollout-jsonl',
              schemaVersion: 1,
              sessionId: sourceSid,
              checkpoint: createHash('sha256').update(snapshotBytes).digest('hex').slice(0, 32),
              sha256: createHash('sha256').update(snapshotBytes).digest('hex'),
              bytes: snapshotBytes.byteLength,
              turnCounter: 1,
              completeness: 'saved-native-state',
              history: 'current-saved-branch',
            },
          },
          source: { snapshotId: 'snap-win', streamId: 'stream-win', contributorId: 'owner-win', deviceId: 'dev-win', cwd: winRoot },
          mapping: [{ sourceRoot: winRoot, targetRoot: dstCwd }],
          configuration: { role: 'default', model: 'deepseek-flash' },
        },
      },
    })
    let receipt = await importer.call(installation, { key: jobKey, authority, command: { action: 'session.import.get', requestId: 'req-cross-os', expectedAuthority } })
    for (let i = 0; i < 40 && receipt?.stage === 'preparing'; i++) {
      await new Promise(r => setTimeout(r, 25))
      receipt = await importer.call(installation, { key: jobKey, authority, command: { action: 'session.import.get', requestId: 'req-cross-os', expectedAuthority } })
    }
    assert.equal(receipt?.stage, 'prepared', receipt?.diagnostic)
    await importer.call(installation, { key: jobKey, authority, command: { action: 'session.import.load', requestId: 'req-cross-os', expectedAuthority } })
    for (let i = 0; i < 40 && receipt?.stage !== 'loaded' && receipt?.stage !== 'failed'; i++) {
      await new Promise(r => setTimeout(r, 25))
      receipt = await importer.call(installation, { key: jobKey, authority, command: { action: 'session.import.get', requestId: 'req-cross-os', expectedAuthority } })
    }
    assert.equal(receipt?.stage, 'loaded', receipt?.diagnostic)
    assert.equal(receipt?.native?.cwd, dstCwd)
    const rolloutFile = await locateCodexRollout(join(codexHome, 'sessions'), receipt!.native!.sessionId)
    assert.ok(rolloutFile, 'imported rollout must exist in codex sessions')
    const writtenLines = (await readFile(rolloutFile, 'utf8')).trim().split('\n').map(line => JSON.parse(line))
    const meta = writtenLines.find(l => l.type === 'session_meta')
    const turnCtxs = writtenLines.filter(l => l.type === 'turn_context')
    const ws = writtenLines.filter(l => l.type === 'world_state').at(-1)
    assert.equal(meta?.payload?.cwd, dstCwd, 'session_meta.cwd must be remapped to dstCwd')
    assert.ok(turnCtxs.length > 0 && turnCtxs.every(t => t.payload?.cwd === dstCwd), 'turn_context.cwd must be remapped to dstCwd')
    assert.equal(ws?.payload?.state?.environments?.environments?.local?.cwd, dstCwd, 'world_state local.cwd must be remapped')
    assert.ok(String(ws?.payload?.state?.environments?.filesystem ?? '').includes(subDir), 'world_state filesystem child path must be remapped to subDir')
    assert.equal(String(ws?.payload?.state?.environments?.filesystem ?? '').includes('C:\\Users\\alice'), false, 'world_state must not retain Windows source path')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('Codex native sessions isolate per-session bound invocation env from other sessions and refresh auth env dynamically on reconnect', {
  category: 'unit',
  reason: 'Regression test for P0-6: bound sessions must never bake single-session invocation env into the shared CodexNativeSessions process, subsequent native actions route to the bound process and dispose on delete, and auth env resolves dynamically on reconnect.',
  timeout: 30_000,
}, async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'teams-codex-p06-isolation-')))
  const savedCodexHome = process.env.CODEX_HOME
  const observed = observedTestContext('codex-p06-isolation')
  try {
    const codexHome = join(root, 'codex-home')
    const cwd = join(root, 'workspace')
    const pluginsRoot = join(root, 'plugins')
    const codexDataDir = join(pluginsRoot, 'agent-adapter-codex', 'data')
    const agentMgmtDataDir = join(pluginsRoot, 'agent-management', 'data')
    await Promise.all([codexHome, cwd, codexDataDir, agentMgmtDataDir].map(dir => mkdir(dir, { recursive: true, mode: 0o700 })))
    process.env.CODEX_HOME = codexHome
    await writeFile(join(codexHome, 'config.toml'), 'model = "deepseek-flash"\n', { mode: 0o600 })

    const envLogPath = join(root, 'native-env-log.jsonl')
    const entry = join(root, process.platform === 'win32' ? 'codex.exe' : 'codex')
    const fakeServer = `#!/usr/bin/env node
const fs = require('node:fs')
if (process.argv.includes('--version')) { process.stdout.write('codex-cli 0.174.0\\n'); process.exit(0) }
let buf = ''
process.stdin.setEncoding('utf8')
process.stdin.on('data', chunk => {
  buf += chunk
  let at
  while ((at = buf.indexOf('\\n')) >= 0) {
    const line = buf.slice(0, at); buf = buf.slice(at + 1)
    if (!line.trim()) continue
    const req = JSON.parse(line), p = req.params || {}
    if (req.id === undefined) continue
    fs.appendFileSync(${JSON.stringify(envLogPath)}, JSON.stringify({
      pid: process.pid,
      method: req.method,
      threadId: p.threadId || null,
      invocation: process.env.ICODE_TEAMS_INVOCATION_CONTEXT || null,
      workContext: process.env.ICODE_TEAMS_WORK_CONTEXT || null,
      authToken: process.env.ICODE_TEAMS_AUTH_TOKEN || null,
    }) + '\\n')
    const reply = result => process.stdout.write(JSON.stringify({ id: req.id, result }) + '\\n')
    if (req.method === 'initialize') { reply({ userAgent: 'fake-codex-0.174.0' }); continue }
    if (req.method === 'account/read') { reply({ requiresOpenaiAuth: false, account: { id: 'acct-1' } }); continue }
    if (req.method === 'thread/resume' || req.method === 'thread/read') {
      reply({ thread: { id: p.threadId, cwd: ${JSON.stringify(cwd)}, status: { type: 'idle' }, updatedAt: 1795918739 } })
      continue
    }
    if (req.method === 'thread/items/list') { reply({ data: [], nextCursor: null }); continue }
    if (req.method === 'thread/list') { reply({ data: [], nextCursor: null }); continue }
    if (req.method === 'turn/start') {
      reply({ turn: { id: 'turn-1' } })
      process.stdout.write(JSON.stringify({ method: 'turn/completed', params: { threadId: p.threadId, turn: { id: 'turn-1', status: 'completed' } } }) + '\\n')
      continue
    }
    if (req.method === 'thread/delete') { reply({}); continue }
    reply({})
  }
})
`
    await writeFile(entry, fakeServer, { mode: 0o755 })
    await chmod(entry, 0o755)

    const installation: CodexInstallation = {
      id: 'codex-inst-iso',
      kind: 'cli',
      entry,
      target: entry,
      version: '0.174.0',
      configRoot: codexHome,
      checkedAt: new Date().toISOString(),
      status: 'ready',
    }
    const sessionA = randomUUID()
    const sessionB = randomUUID()
    const sessionUnbound = randomUUID()
    const makeInvocation = (sessionId: string, requestId: string) => {
      const locator = { requestId, componentId: 'team-collaboration' }
      const context = {
        contractVersion: 1 as const,
        componentId: 'team-collaboration',
        scope: { projectId: 'proj-iso', taskId: 'task-' + requestId },
        authority: { subject: 'alice', serviceBindingId: 'sha256:' + 'a'.repeat(64) },
        source: { sessionId, cwd, owner: { adapterId: 'codex', instanceId: installation.id, environment: 'local' as const } },
        locator,
      }
      return {
        ICODE_TEAMS_CLI: join(root, 'teams-cli'),
        ICODE_TEAMS_WORK_CONTEXT: JSON.stringify(locator),
        ICODE_TEAMS_INVOCATION_CONTEXT: JSON.stringify(context),
      }
    }
    const invA = makeInvocation(sessionA, 'req-A')
    const invB = makeInvocation(sessionB, 'req-B')
    await bindCodexSessionInvocation(agentMgmtDataDir, installation, { sessionId: sessionA, cwd }, invA)
    await bindCodexSessionInvocation(agentMgmtDataDir, installation, { sessionId: sessionB, cwd }, invB)

    let currentToken = 'token-v1'
    const callPlugin = async (componentId: string, input: any) => {
      if (componentId === 'auth-management' && input?.action === 'resolve-env') {
        return { env: { ICODE_TEAMS_AUTH_TOKEN: currentToken } }
      }
      throw new Error(`Unexpected peer call: ${componentId}`)
    }

    const artifact = await packAgentAdapterCodex('1.0.0-test', join(root, 'artifact.json'))
    const modulePath = join(root, 'business.mjs')
    await writeFile(modulePath, artifact.files['business.js'])
    const factory = (await importFixtureModule(pathToFileURL(modulePath).href)).default
    await observed.context.plugin(factory, { dataDir: codexDataDir })
    const service = observed.context.get('agent-adapter-codex') as {
      call(input: unknown, callPlugin?: (componentId: string, input: unknown) => Promise<unknown>): Promise<any>
    }

    await service.call({ command: { action: 'native.resume', sessionId: sessionA, cwd }, installation }, callPlugin)
    await service.call({ command: { action: 'native.send', sessionId: sessionA, message: 'hello from A' }, installation }, callPlugin)
    await service.call({ command: { action: 'native.resume', sessionId: sessionB, cwd }, installation }, callPlugin)
    await service.call({ command: { action: 'native.send', sessionId: sessionB, message: 'hello from B' }, installation }, callPlugin)
    await service.call({ command: { action: 'native.resume', sessionId: sessionUnbound, cwd }, installation }, callPlugin)
    await service.call({ command: { action: 'native.list' }, installation }, callPlugin)

    const entries = (await readFile(envLogPath, 'utf8')).trim().split('\n').map(line => JSON.parse(line)) as Array<{
      pid: number; method: string; threadId: string | null; invocation: string | null; workContext: string | null; authToken: string | null
    }>
    const sendA = entries.find(e => e.method === 'turn/start' && e.threadId === sessionA)
    const sendB = entries.find(e => e.method === 'turn/start' && e.threadId === sessionB)
    const resumeUnbound = entries.find(e => e.method === 'thread/resume' && e.threadId === sessionUnbound)
    const listCall = entries.find(e => e.method === 'thread/list')

    assert.ok(sendA && sendB && resumeUnbound && listCall)
    assert.equal(sendA.invocation, invA.ICODE_TEAMS_INVOCATION_CONTEXT, 'Session A must run with invocation A')
    assert.equal(sendB.invocation, invB.ICODE_TEAMS_INVOCATION_CONTEXT, 'Session B must run with invocation B')
    assert.notEqual(sendA.pid, sendB.pid, 'Bound sessions A and B must use distinct isolated app-server processes')
    assert.equal(resumeUnbound.invocation, null, 'Unbound session must NOT inherit invocation A or B')
    assert.equal(resumeUnbound.workContext, null, 'Unbound session must NOT inherit work context')
    assert.equal(listCall.invocation, null, 'Shared unbound native process must never carry single-session invocation env')
    assert.notEqual(listCall.pid, sendA.pid)
    assert.notEqual(listCall.pid, sendB.pid)
    assert.equal(sendA.authToken, 'token-v1')

    await service.call({ command: { action: 'native.delete', sessionId: sessionA }, installation }, callPlugin)
    currentToken = 'token-v2'
    await service.call({ command: { action: 'native.resume', sessionId: sessionA, cwd }, installation }, callPlugin)
    const afterRotate = (await readFile(envLogPath, 'utf8')).trim().split('\n').map(line => JSON.parse(line)) as Array<{
      pid: number; method: string; threadId: string | null; authToken: string | null
    }>
    const resumedAAgain = afterRotate.filter(e => e.method === 'thread/resume' && e.threadId === sessionA).at(-1)
    assert.ok(resumedAAgain)
    assert.notEqual(resumedAAgain.pid, sendA.pid, 'Re-resuming after native.delete must spawn a fresh process')
    assert.equal(resumedAAgain.authToken, 'token-v2', 'Dynamic resolveEnv must supply rotated auth token on reconnect')
  } finally {
    await observed.context.fiber.dispose()
    if (savedCodexHome === undefined) delete process.env.CODEX_HOME
    else process.env.CODEX_HOME = savedCodexHome
    await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  }
})

caseTest('Codex work launch enforces configurationProof drift, strict sessionId/model validation, cwd parity, adoption authority, and optional auth error narrowing', {
  category: 'unit',
  reason: 'Regression tests for P1 work-launch/session-invocation audit findings: proof drift & configRevision hash, new-mode sessionId & UUID/model validation, builtin skill file locking, cwd parity across preview/configuration/adopt, adoption authority & existing-binding parity, and narrow optional auth error handling.',
  timeout: 30_000,
}, async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'teams-codex-p1-work-')))
  const savedHome = process.env.HOME
  const savedUserProfile = process.env.USERPROFILE
  try {
    const fakeHome = join(root, 'home')
    const codexHome = join(root, 'codex-home')
    const workDir = join(root, 'repo')
    const otherDir = join(root, 'other-repo')
    const pluginsRoot = join(root, 'plugins')
    const dataDir = join(pluginsRoot, 'agent-management', 'data')
    const resourceDataDir = join(pluginsRoot, 'agent-resources', 'data')
    await Promise.all([
      mkdir(join(codexHome, 'sessions', '2026', '11', '28'), { recursive: true, mode: 0o700 }),
      mkdir(fakeHome, { recursive: true, mode: 0o700 }),
      mkdir(workDir, { recursive: true, mode: 0o700 }),
      mkdir(otherDir, { recursive: true, mode: 0o700 }),
      mkdir(dataDir, { recursive: true, mode: 0o700 }),
      mkdir(resourceDataDir, { recursive: true, mode: 0o700 }),
    ])
    process.env.HOME = fakeHome
    process.env.USERPROFILE = fakeHome
    await writeFile(join(codexHome, 'config.toml'), 'model = "deepseek-flash"\n', { mode: 0o600 })

    const codexBin = join(root, 'fake-codex')
    await writeFile(codexBin, fakeCodexAppServer, { mode: 0o755 })
    await chmod(codexBin, 0o755)
    const installation: CodexInstallation = {
      id: randomUUID(),
      kind: 'cli',
      entry: codexBin,
      target: codexBin,
      version: '0.172.0',
      configRoot: codexHome,
      checkedAt: new Date().toISOString(),
      status: 'ready',
    }
    const sessionId = randomUUID()
    const rolloutPath = join(codexHome, 'sessions', '2026', '11', '28', `rollout-2026-11-28T01-00-00-${sessionId}.jsonl`)
    await writeFile(rolloutPath, buildSampleRollout(sessionId, workDir, 'deepseek-flash'), { mode: 0o600 })

    const basePlan = {
      contractVersion: 1 as const,
      cwd: workDir,
      mode: 'new' as const,
      configuration: { role: 'default', model: 'deepseek-flash' },
      invocationContext: JSON.stringify({ requestId: 'req-proof-1', componentId: 'team-collaboration' }),
    }
    const pre1 = await codexWorkLaunch(dataDir, installation, { action: 'work.preflight', plan: basePlan }) as {
      status: string; requestSha256: string; configurationProof: { roleFingerprint: string; modelFingerprint: string }
    }
    assert.equal(pre1.status, 'ready')

    await writeFile(join(codexHome, 'config.toml'), 'model = "deepseek-flash"\n# updated comment\n', { mode: 0o600 })
    const pre2 = await codexWorkLaunch(dataDir, installation, { action: 'work.preflight', plan: basePlan }) as {
      status: string; requestSha256: string; configurationProof: { roleFingerprint: string; modelFingerprint: string }
    }
    assert.equal(pre2.status, 'ready')
    assert.notEqual(pre2.requestSha256, pre1.requestSha256, 'requestSha256 must include defaults.configRevision')
    assert.notEqual(pre2.configurationProof.modelFingerprint, pre1.configurationProof.modelFingerprint)

    const driftedPreflight = await codexWorkLaunch(dataDir, installation, {
      action: 'work.preflight',
      plan: { ...basePlan, configurationProof: pre1.configurationProof },
    }) as { status: string; code?: string; error?: string; reason?: string }
    assert.equal(driftedPreflight.status, 'configuration-unavailable')
    assert.equal(driftedPreflight.code, 'configuration-unavailable')
    assert.ok(driftedPreflight.error && driftedPreflight.reason)

    const driftedStart = await codexWorkLaunch(dataDir, installation, {
      action: 'work.start',
      plan: { ...basePlan, configurationProof: pre1.configurationProof },
    }) as { status: string; code?: string; error?: string; reason?: string }
    assert.equal(driftedStart.status, 'blocked')
    assert.equal(driftedStart.code, 'configuration-unavailable')
    assert.ok(driftedStart.error && driftedStart.reason)

    await assert.rejects(
      codexWorkLaunch(dataDir, installation, { action: 'work.preflight', plan: { ...basePlan, sessionId } }),
      /cannot specify an existing sessionId/,
    )
    await assert.rejects(
      codexWorkLaunch(dataDir, installation, { action: 'work.start', plan: { ...basePlan, sessionId } }),
      /cannot specify an existing sessionId/,
    )
    await assert.rejects(
      codexWorkLaunch(dataDir, installation, { action: 'work.preflight', plan: { ...basePlan, mode: 'resume', sessionId: 'not-a-uuid' } }),
      /Invalid Codex session identity/,
    )

    for (const badModel of ['-evil-flag', 'model with space', 'model\nnewline', 'x'.repeat(129)]) {
      await assert.rejects(
        codexWorkLaunch(dataDir, installation, {
          action: 'work.preflight',
          plan: { ...basePlan, configuration: { role: 'default', model: badModel } },
        }),
        /Invalid Codex model identifier/,
      )
      await assert.rejects(
        codexWorkLaunch(dataDir, installation, {
          action: 'work.start',
          plan: { ...basePlan, configuration: { role: 'default', model: badModel } },
        }),
        /Invalid Codex model identifier/,
      )
    }
    const badModelSessionId = randomUUID()
    const badModelRollout = join(codexHome, 'sessions', '2026', '11', '28', `rollout-2026-11-28T01-00-00-${badModelSessionId}.jsonl`)
    await writeFile(badModelRollout, buildSampleRollout(badModelSessionId, workDir, '--dangerously-bypass'), { mode: 0o600 })
    await assert.rejects(
      codexWorkLaunch(dataDir, installation, {
        action: 'work.session.resume',
        native: { adapterId: 'codex', instanceId: installation.id, environment: 'local', sessionId: badModelSessionId, cwd: workDir },
      }),
      /Invalid Codex model identifier/,
    )

    const skillBody = '---\nname: test-locked-skill\ndescription: lock test\n---\n# Body\n'
    const skillBodyBuf = Buffer.from(skillBody, 'utf8')
    const artifactPayload = JSON.stringify({
      schemaVersion: 1,
      componentId: 'skill-test-locked-skill',
      type: 'skill',
      hostApi: 'skill-v1',
      name: 'test-locked-skill',
      version: '1.0.0',
      dependencies: [],
      supersedes: ['skill-old-locked-skill'],
      files: [{ path: 'SKILL.md', sha256: createHash('sha256').update(skillBodyBuf).digest('hex'), executable: false, content: skillBodyBuf.toString('base64') }],
    })
    const artifactSha = createHash('sha256').update(artifactPayload).digest('hex')
    const artifactDir = join(resourceDataDir, 'builtin', artifactSha)
    await mkdir(artifactDir, { recursive: true, mode: 0o700 })
    await writeFile(join(artifactDir, 'artifact.json'), artifactPayload, { mode: 0o600 })
    const lockArgsSeen: string[] = []
    const origSpawn = childProcess.spawn
    t.mock.method(childProcess, 'spawn', ((...args: Parameters<typeof childProcess.spawn>) => {
      if (Array.isArray(args[1])) {
        const hit = args[1].find(arg => arg.includes('.teams-test-locked-skill.lock') || arg.includes('.teams-old-locked-skill.lock'))
        if (hit) lockArgsSeen.push(hit)
      }
      return origSpawn(...args)
    }) as typeof childProcess.spawn)
    syncBuiltinESMExports()
    try {
      const pins = await codexWorkLaunch(dataDir, installation, {
        action: 'work.builtin.install',
        retireSuperseded: true,
        skills: [{ componentId: 'skill-test-locked-skill', name: 'test-locked-skill', version: '1.0.0', sha256: artifactSha, directory: artifactDir }],
      }) as Array<{ name: string }>
      assert.equal(pins.length, 1)
      assert.equal(pins[0]!.name, 'test-locked-skill')
      assert.ok(lockArgsSeen.some(p => p.includes('.teams-test-locked-skill.lock')), 'installBuiltinSkill must acquire cross-process file lock')
      assert.ok(lockArgsSeen.some(p => p.includes('.teams-old-locked-skill.lock')), 'archiveSupersededSkills must acquire cross-process file lock')
    } finally {
      t.mock.restoreAll()
      syncBuiltinESMExports()
    }

    const badPreview = await previewCodexWork(installation, { sessionId, cwd: otherDir })
    assert.equal(badPreview.available, false)
    if (!badPreview.available) assert.match(badPreview.reason, /目录与记录不一致/)

    await assert.rejects(
      codexSavedSessionConfiguration(installation, { sessionId: 'not-a-uuid', cwd: workDir }),
      /Invalid Codex session configuration target/,
    )
    await assert.rejects(
      codexSavedSessionConfiguration(installation, { sessionId, cwd: 'relative/path' }),
      /Invalid Codex session configuration target/,
    )
    await assert.rejects(
      codexSavedSessionConfiguration(installation, { sessionId, cwd: otherDir }),
      /目录与原记录不一致/,
    )

    const identity = { contractVersion: 1 as const, subject: 'alice', serviceBindingId: 'sha256:' + 'a'.repeat(64) }
    const makeInvocation = (opts: {
      requestId?: string
      projectId?: string
      subject?: string
      serviceBindingId?: string
      cwdOverride?: string
      omitContext?: boolean
    } = {}) => {
      const locator = { requestId: opts.requestId ?? 'req-adopt-1', componentId: 'team-collaboration' }
      const context = {
        contractVersion: 1 as const,
        componentId: 'team-collaboration',
        scope: { projectId: opts.projectId ?? 'proj-1' },
        authority: { subject: opts.subject ?? identity.subject, serviceBindingId: opts.serviceBindingId ?? identity.serviceBindingId },
        source: {
          sessionId,
          cwd: opts.cwdOverride ?? workDir,
          owner: { adapterId: 'codex', instanceId: installation.id, environment: 'local' as const },
        },
        locator,
      }
      return {
        ICODE_TEAMS_CLI: join(root, 'teams-cli'),
        ICODE_TEAMS_WORK_CONTEXT: JSON.stringify(locator),
        ...(opts.omitContext ? {} : { ICODE_TEAMS_INVOCATION_CONTEXT: JSON.stringify(context) }),
      }
    }

    await assert.rejects(
      adoptCodexOriginalInvocation(dataDir, installation, {
        action: 'work.invocation.adopt',
        native: { sessionId, cwd: workDir },
        invocation: makeInvocation({ omitContext: true }),
      }, async () => identity),
      /requires ICODE_TEAMS_INVOCATION_CONTEXT/,
    )
    await assert.rejects(
      adoptCodexOriginalInvocation(dataDir, installation, {
        action: 'work.invocation.adopt',
        native: { sessionId, cwd: workDir },
        invocation: makeInvocation({ subject: 'bob' }),
      }, async () => identity),
      /account or service changed/,
    )
    await assert.rejects(
      adoptCodexOriginalInvocation(dataDir, installation, {
        action: 'work.invocation.adopt',
        native: { sessionId, cwd: workDir },
        invocation: makeInvocation({ serviceBindingId: 'sha256:' + 'b'.repeat(64) }),
      }, async () => identity),
      /account or service changed/,
    )
    await assert.rejects(
      adoptCodexOriginalInvocation(dataDir, installation, {
        action: 'work.invocation.adopt',
        native: { sessionId, cwd: otherDir },
        invocation: makeInvocation({ cwdOverride: otherDir }),
      }, async () => identity),
      /目录与原记录不一致/,
    )

    const adopted = await adoptCodexOriginalInvocation(dataDir, installation, {
      action: 'work.invocation.adopt',
      native: { sessionId, cwd: workDir },
      invocation: makeInvocation(),
    }, async () => identity)
    assert.equal(adopted.adopted, true)
    const adoptedAgain = await adoptCodexOriginalInvocation(dataDir, installation, {
      action: 'work.invocation.adopt',
      native: { sessionId, cwd: workDir },
      invocation: makeInvocation(),
    }, async () => identity)
    assert.equal(adoptedAgain.adopted, true)

    await assert.rejects(
      adoptCodexOriginalInvocation(dataDir, installation, {
        action: 'work.invocation.adopt',
        native: { sessionId, cwd: workDir },
        invocation: makeInvocation({ requestId: 'req-adopt-different' }),
      }, async () => identity),
      /exact original locator/,
    )
    await assert.rejects(
      adoptCodexOriginalInvocation(dataDir, installation, {
        action: 'work.invocation.adopt',
        native: { sessionId, cwd: workDir },
        invocation: makeInvocation({ projectId: 'proj-other' }),
      }, async () => identity),
      /different original work scope/,
    )
    await assert.rejects(
      bindCodexSessionInvocation(dataDir, installation, { sessionId, cwd: workDir }, makeInvocation({ projectId: 'proj-other' })),
      /different original work scope/,
    )
    await assert.rejects(
      bindCodexSessionInvocation(dataDir, installation, { sessionId, cwd: workDir }, makeInvocation({ subject: 'bob' })),
      /different original work scope/,
    )

    const teamsCliPath = join(root, 'teams-cli')
    const pureLocatorResume = await bindCodexSessionInvocation(dataDir, installation, { sessionId, cwd: workDir }, {
      ICODE_TEAMS_CLI: teamsCliPath,
      ICODE_TEAMS_WORK_CONTEXT: JSON.stringify({ requestId: 'req-resume-2', componentId: 'team-collaboration' }),
    })
    assert.equal(pureLocatorResume.ICODE_TEAMS_WORK_CONTEXT, JSON.stringify({ requestId: 'req-adopt-1', componentId: 'team-collaboration' }))
    assert.ok(pureLocatorResume.ICODE_TEAMS_INVOCATION_CONTEXT, 'pure-locator resume must retain original persisted full invocation')

    const sessionIdLocatorOnly = randomUUID()
    const firstLocatorOnly = await bindCodexSessionInvocation(dataDir, installation, { sessionId: sessionIdLocatorOnly, cwd: workDir }, {
      ICODE_TEAMS_CLI: teamsCliPath,
      ICODE_TEAMS_WORK_CONTEXT: JSON.stringify({ requestId: 'req-new-1', componentId: 'team-collaboration' }),
    })
    const resumedLocatorOnly = await bindCodexSessionInvocation(dataDir, installation, { sessionId: sessionIdLocatorOnly, cwd: workDir }, {
      ICODE_TEAMS_CLI: teamsCliPath,
      ICODE_TEAMS_WORK_CONTEXT: JSON.stringify({ requestId: 'req-resume-2', componentId: 'team-collaboration' }),
    })
    assert.deepEqual(resumedLocatorOnly, firstLocatorOnly)

    await assert.rejects(
      resolveTeamsAuthEnvironment(async () => { throw Object.assign(new Error('did not declare dependency auth-management'), { code: 'UNDECLARED_DEPENDENCY' }) }),
      /did not declare dependency/,
    )
    await assert.rejects(
      resolveTeamsAuthEnvironment(async () => { throw new Error('plugin did not declare dependency auth-management') }),
      /did not declare dependency/,
    )
    await assert.rejects(
      resolveTeamsAuthEnvironment(async () => { throw Object.assign(new Error('other-plugin is incompatible'), { code: 'INCOMPATIBLE_DEPENDENCY' }) }),
      /other-plugin is incompatible/,
    )
    assert.deepEqual(
      await resolveTeamsAuthEnvironment(async () => { throw Object.assign(new Error('auth-management version mismatch'), { code: 'INCOMPATIBLE_DEPENDENCY' }) }),
      {},
    )
    assert.deepEqual(
      await resolveTeamsAuthEnvironment(async () => { throw new Error('bundle auth-management is not loaded') }),
      {},
    )
  } finally {
    if (savedHome === undefined) delete process.env.HOME
    else process.env.HOME = savedHome
    if (savedUserProfile === undefined) delete process.env.USERPROFILE
    else process.env.USERPROFILE = savedUserProfile
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('Codex session.import.open merges Teams auth env, Windows override expands extensions, and configurationPort.definition redacts credentials', {
  category: 'unit',
  reason: 'Regression tests for P1 auth env on session.import.open, win32 extensionless ICODE_CODEX_COMMAND expansion, and credential redaction in configuration-port definition captures.',
  timeout: 30_000,
}, async () => {
  assert.deepEqual(
    expandCodexOverrideEntries('C:\\Users\\alice\\AppData\\Roaming\\npm\\codex', 'win32'),
    [
      'C:\\Users\\alice\\AppData\\Roaming\\npm\\codex.exe',
      'C:\\Users\\alice\\AppData\\Roaming\\npm\\codex.cmd',
      'C:\\Users\\alice\\AppData\\Roaming\\npm\\codex',
    ],
  )
  assert.deepEqual(
    expandCodexOverrideEntries('C:\\Users\\alice\\bin\\codex.exe', 'win32'),
    ['C:\\Users\\alice\\bin\\codex.exe'],
  )
  assert.deepEqual(
    expandCodexOverrideEntries('C:\\Users\\alice\\npm\\codex.cmd', 'win32'),
    ['C:\\Users\\alice\\npm\\codex.cmd'],
  )
  assert.deepEqual(
    expandCodexOverrideEntries('/usr/local/bin/codex', 'linux'),
    ['/usr/local/bin/codex'],
  )

  const secretToml = [
    'model = "deepseek-flash"',
    'model_provider = "deepseek"',
    'model_auto_compact_token_limit = 64000',
    '',
    '[model_providers.deepseek]',
    'name = "DeepSeek"',
    'base_url = "https://api.deepseek.com/v1"',
    'env_key = "DEEPSEEK_API_KEY"',
    'api_key = "sk-provider-secret-1"',
    'apiKey = "sk-provider-secret-2"',
    'experimental_bearer_token = "tok-provider-secret-3"',
    'secret = "sec-provider-4"',
    'password = "pw-provider-5"',
    'authorization = "Bearer auth-provider-6"',
    '[model_providers.deepseek.http_headers]',
    'Authorization = "Bearer header-secret-7"',
    '[model_providers.deepseek.env]',
    'CUSTOM_VAR = "env-secret-8"',
    '',
    '[mcp_servers.portable_http]',
    'url = "https://mcp.example.com/http"',
    '[mcp_servers.portable_http.http_headers]',
    'Authorization = "Bearer mcp-http-secret"',
    'X-Custom = "custom-header-secret"',
    '',
    '[mcp_servers.portable_stdio]',
    'command = "npx"',
    'args = ["-y", "demo-mcp"]',
    '[mcp_servers.portable_stdio.env]',
    'GITHUB_TOKEN = "ghp_stdio_secret"',
    'NON_SENSITIVE_NAME = "opaque-env-secret"',
    '',
    '[mcp_servers.native_mcp]',
    'url = "https://mcp.example.com/native"',
    'bearer_token_env_var = "MCP_BEARER_ENV"',
    'api_key = "sk-mcp-native-secret"',
    '[mcp_servers.native_mcp.http_headers]',
    'Authorization = "Bearer mcp-native-header-secret"',
    '[mcp_servers.native_mcp.env_http_headers]',
    'X-Auth = "MCP_HEADER_ENV_NAME"',
  ].join('\n') + '\n'

  const port = codexConfigurationPort('codex-redact-test', async () => ({
    document: { key: 'user_config', path: '/tmp/config.toml', format: 'toml', content: secretToml, revision: 'r1' },
  }) as never)

  const [modelRes] = await port.list('model')
  const modelDoc = await port.read('model', modelRes!)
  const modelDef = await port.definition!('model', modelDoc, modelDoc.content)
  assert.equal(modelDef.payload.kind, 'native')
  if (modelDef.payload.kind !== 'native') throw new Error('Expected native model payload')
  for (const leaked of [
    'sk-provider-secret-1', 'sk-provider-secret-2', 'tok-provider-secret-3',
    'sec-provider-4', 'pw-provider-5', 'auth-provider-6', 'header-secret-7', 'env-secret-8',
  ]) {
    assert.equal(modelDef.payload.content.includes(leaked), false, `model definition must not leak ${leaked}`)
  }
  assert.ok(modelDef.payload.content.includes('DEEPSEEK_API_KEY'), 'env_key env-var name must be preserved')
  assert.ok(modelDef.payload.content.includes('64000'), 'model_auto_compact_token_limit must be preserved')
  assert.ok(modelDef.payload.content.includes('[REDACTED]'))

  const mcpList = await port.list('mcp')
  const httpRes = mcpList.find(r => r.name === 'portable_http')!
  const httpDoc = await port.read('mcp', httpRes)
  const httpDef = await port.definition!('mcp', httpDoc, httpDoc.content)
  assert.equal(httpDef.payload.kind, 'mcp')
  if (httpDef.payload.kind !== 'mcp' || httpDef.payload.transport !== 'http') throw new Error('Expected portable http mcp')
  assert.deepEqual(httpDef.payload.headers, { Authorization: '[REDACTED]', 'X-Custom': '[REDACTED]' })

  const stdioRes = mcpList.find(r => r.name === 'portable_stdio')!
  const stdioDoc = await port.read('mcp', stdioRes)
  const stdioDef = await port.definition!('mcp', stdioDoc, stdioDoc.content)
  assert.equal(stdioDef.payload.kind, 'mcp')
  if (stdioDef.payload.kind !== 'mcp' || stdioDef.payload.transport !== 'stdio') throw new Error('Expected portable stdio mcp')
  assert.deepEqual(stdioDef.payload.env, { GITHUB_TOKEN: '[REDACTED]', NON_SENSITIVE_NAME: '[REDACTED]' })

  const nativeRes = mcpList.find(r => r.name === 'native_mcp')!
  const nativeDoc = await port.read('mcp', nativeRes)
  const nativeDef = await port.definition!('mcp', nativeDoc, nativeDoc.content)
  assert.equal(nativeDef.payload.kind, 'native')
  if (nativeDef.payload.kind !== 'native') throw new Error('Expected native mcp json')
  assert.equal(nativeDef.payload.content.includes('sk-mcp-native-secret'), false)
  assert.equal(nativeDef.payload.content.includes('mcp-native-header-secret'), false)
  const parsedNativeMcp = JSON.parse(nativeDef.payload.content) as Record<string, any>
  assert.equal(parsedNativeMcp.bearer_token_env_var, 'MCP_BEARER_ENV')
  assert.deepEqual(parsedNativeMcp.env_http_headers, { 'X-Auth': 'MCP_HEADER_ENV_NAME' })
  assert.equal(parsedNativeMcp.api_key, '[REDACTED]')
  assert.deepEqual(parsedNativeMcp.http_headers, { Authorization: '[REDACTED]' })

  if (process.platform !== 'linux') return
  const root = await realpath(await mkdtemp(join(tmpdir(), 'teams-codex-import-auth-')))
  const savedDisplay = process.env.DISPLAY
  const savedWayland = process.env.WAYLAND_DISPLAY
  const savedCodexHome = process.env.CODEX_HOME
  const observed = observedTestContext('codex-import-auth')
  try {
    delete process.env.DISPLAY
    delete process.env.WAYLAND_DISPLAY
    const codexHome = join(root, 'codex-home')
    const srcCwd = join(root, 'src')
    const dstCwd = join(root, 'dst')
    const pluginsRoot = join(root, 'plugins')
    const codexDataDir = join(pluginsRoot, 'agent-adapter-codex', 'data')
    const agentMgmtDataDir = join(pluginsRoot, 'agent-management', 'data')
    await Promise.all([
      mkdir(join(codexHome, 'sessions', '2026', '11', '28'), { recursive: true, mode: 0o700 }),
      mkdir(srcCwd, { recursive: true, mode: 0o700 }),
      mkdir(dstCwd, { recursive: true, mode: 0o700 }),
      mkdir(codexDataDir, { recursive: true, mode: 0o700 }),
      mkdir(agentMgmtDataDir, { recursive: true, mode: 0o700 }),
    ])
    process.env.CODEX_HOME = codexHome
    await writeFile(join(codexHome, 'config.toml'), 'model = "deepseek-flash"\n', { mode: 0o600 })
    const entry = join(root, 'fake-codex')
    await writeFile(entry, fakeCodexAppServer, { mode: 0o755 })
    await chmod(entry, 0o755)
    const installation: CodexInstallation = {
      id: randomUUID(),
      kind: 'cli',
      entry,
      target: entry,
      version: '0.172.0',
      configRoot: codexHome,
      checkedAt: new Date().toISOString(),
      status: 'ready',
    }
    const sourceSid = randomUUID()
    const snapshotBytes = Buffer.from(buildSampleRollout(sourceSid, srcCwd, 'deepseek-flash'), 'utf8')
    const snapshotPath = join(root, 'snapshot.jsonl')
    await writeFile(snapshotPath, snapshotBytes, { mode: 0o600 })

    const artifact = await packAgentAdapterCodex('1.0.0-test', join(root, 'artifact.json'))
    const modPath = join(root, 'business.mjs')
    await writeFile(modPath, artifact.files['business.js'])
    await observed.context.plugin((await importFixtureModule(pathToFileURL(modPath).href)).default, { dataDir: codexDataDir })
    const service = observed.context.get('agent-adapter-codex') as {
      call(input: unknown, callPlugin?: unknown, caller?: { componentId: string }): Promise<any>
    }
    let resolvedAuthEnvCalls = 0
    const callPlugin = async (componentId: string, cmd: Record<string, unknown>) => {
      if (componentId === 'auth-management' && cmd.action === 'resolve-env') {
        resolvedAuthEnvCalls++
        return { env: { ICODE_TEAMS_AUTH_MODE: 'token', ICODE_TEAMS_AUTH_TOKEN: 'import-open-token-xyz', ICODE_TEAMS_API_ORIGIN: 'https://teams.example' } }
      }
      throw new Error(`Unexpected peer call ${componentId}`)
    }
    const caller = { componentId: 'agent-execution' }
    const authority = { subject: 'member-1', serviceBinding: 'https://teams.example/', deviceId: 'dev-1' }
    const expectedAuthority = { subject: authority.subject, serviceBinding: authority.serviceBinding }
    const jobKey = createHash('sha256').update('import-open-auth-job').digest('hex')
    await service.call({
      command: {
        action: 'session.import.prepare',
        job: {
          key: jobKey,
          authority,
          command: {
            action: 'session.import.prepare',
            requestId: 'req-open-auth',
            expectedAuthority,
            owner: { adapterId: 'codex', instanceId: installation.id, environment: 'local' },
            plan: {
              snapshot: {
                path: snapshotPath,
                metadata: {
                  format: 'codex-rollout-jsonl',
                  schemaVersion: 1,
                  sessionId: sourceSid,
                  checkpoint: createHash('sha256').update(snapshotBytes).digest('hex').slice(0, 32),
                  sha256: createHash('sha256').update(snapshotBytes).digest('hex'),
                  bytes: snapshotBytes.byteLength,
                  turnCounter: 1,
                  completeness: 'saved-native-state',
                  history: 'current-saved-branch',
                },
              },
              source: { snapshotId: 'snap-1', streamId: 'stream-1', contributorId: 'owner', deviceId: 'dev-src', cwd: srcCwd },
              mapping: [{ sourceRoot: srcCwd, targetRoot: dstCwd }],
              configuration: { role: 'default', model: 'deepseek-flash' },
            },
          },
        },
      },
      installation,
    }, callPlugin, caller)

    const poll = async (until: (stage: string) => boolean) => {
      let receipt: any
      for (let i = 0; i < 60; i++) {
        receipt = await service.call({
          command: { action: 'session.import.get', job: { key: jobKey, authority, command: { action: 'session.import.get', requestId: 'req-open-auth', expectedAuthority } } },
          installation,
        }, callPlugin, caller)
        if (until(receipt?.stage)) return receipt
        await new Promise(r => setTimeout(r, 25))
      }
      return receipt
    }
    assert.equal((await poll(s => s !== 'preparing'))?.stage, 'prepared')
    await service.call({
      command: { action: 'session.import.load', job: { key: jobKey, authority, command: { action: 'session.import.load', requestId: 'req-open-auth', expectedAuthority } } },
      installation,
    }, callPlugin, caller)
    assert.equal((await poll(s => s === 'loaded' || s === 'failed'))?.stage, 'loaded')

    const opened = await service.call({
      command: { action: 'session.import.open', job: { key: jobKey, authority, command: { action: 'session.import.open', requestId: 'req-open-auth', expectedAuthority } } },
      installation,
    }, callPlugin, caller)
    const instructions = String((opened?.terminal as { instructions?: string } | undefined)?.instructions ?? '')
    assert.equal(resolvedAuthEnvCalls, 1, 'session.import.open must call auth-management resolve-env')
    assert.ok(instructions.includes('ICODE_TEAMS_AUTH_MODE='), 'session.import.open must merge resolved Teams auth env into terminal launch')
    assert.ok(instructions.includes('ICODE_TEAMS_API_ORIGIN='))
    assert.ok(instructions.includes('https://teams.example'))
    assert.equal(instructions.includes('import-open-token-xyz'), false, 'ephemeral auth token must stay hidden from copyable plain-text instructions')
  } finally {
    await observed.context.fiber.dispose()
    if (savedDisplay === undefined) delete process.env.DISPLAY
    else process.env.DISPLAY = savedDisplay
    if (savedWayland === undefined) delete process.env.WAYLAND_DISPLAY
    else process.env.WAYLAND_DISPLAY = savedWayland
    if (savedCodexHome === undefined) delete process.env.CODEX_HOME
    else process.env.CODEX_HOME = savedCodexHome
    await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  }
})

caseTest('Codex native sessions block read-to-send bypass, deduplicate and clean up hydrate, isolate history overflow, cap diffs, and terminate timed-out RPCs', {
  category: 'unit',
  reason: 'Regression tests for P1 native-sessions concurrency, isolation, memory bounds, and timeout termination.',
  timeout: 30_000,
}, async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'teams-codex-p1-native-')))
  try {
    const codexHome = join(root, 'codex-home')
    const cwd = join(root, 'workspace')
    const logPath = join(root, 'rpc.jsonl')
    const exitPath = join(root, 'exited.txt')
    await Promise.all([mkdir(codexHome, { recursive: true, mode: 0o700 }), mkdir(cwd, { recursive: true, mode: 0o700 })])

    const serverScript = `#!/usr/bin/env node
const fs = require('node:fs')
process.on('SIGTERM', () => { fs.appendFileSync(${JSON.stringify(exitPath)}, process.pid + '\\n'); process.exit(0) })
let buf = '', seq = 0, failReadOnce = true
process.stdin.setEncoding('utf8')
process.stdin.on('data', chunk => {
  buf += chunk
  let at
  while ((at = buf.indexOf('\\n')) >= 0) {
    const line = buf.slice(0, at); buf = buf.slice(at + 1)
    if (!line.trim()) continue
    const req = JSON.parse(line), p = req.params || {}
    if (req.id === undefined) continue
    fs.appendFileSync(${JSON.stringify(logPath)}, JSON.stringify({ pid: process.pid, method: req.method, params: p }) + '\\n')
    const send = msg => process.stdout.write(JSON.stringify(msg) + '\\n')
    if (req.method === 'initialize') { send({ id: req.id, result: { userAgent: 'fake-p1' } }); continue }
    if (req.method === 'thread/start') {
      if (p.model === 'hang-start') continue
      const id = '10000000-0000-4000-8000-00000000000' + (++seq)
      send({ id: req.id, result: { thread: { id, cwd: p.cwd, status: { type: 'idle' }, updatedAt: 1795918739 } } })
      continue
    }
    if (req.method === 'thread/read') {
      if (p.threadId === 'fail-once-id' && failReadOnce) {
        failReadOnce = false
        send({ id: req.id, error: { code: -32000, message: 'temporary read failure' } })
        continue
      }
      setTimeout(() => {
        send({ id: req.id, result: { thread: { id: p.threadId, cwd: ${JSON.stringify(cwd)}, status: { type: 'idle' }, updatedAt: 1795918739 } } })
      }, 40)
      continue
    }
    if (req.method === 'thread/resume') {
      if (p.threadId === 'hang-resume-id') continue
      setTimeout(() => {
        send({ id: req.id, result: { thread: { id: p.threadId, cwd: ${JSON.stringify(cwd)}, status: { type: 'idle' }, updatedAt: 1795918739 } } })
      }, 30)
      continue
    }
    if (req.method === 'thread/items/list') {
      send({ id: req.id, result: { data: [], nextCursor: null } })
      continue
    }
    if (req.method === 'turn/start') {
      const text = p.input?.[0]?.text || ''
      if (text === 'hang-turn') continue
      const turnId = 'turn-' + (++seq)
      send({ id: req.id, result: { turn: { id: turnId } } })
      setTimeout(() => {
        if (text === 'overflow-me') {
          send({ method: 'item/completed', params: { threadId: p.threadId, item: { id: 'big-1', type: 'agentMessage', text: 'a'.repeat(1_200_000) } } })
          send({ method: 'item/completed', params: { threadId: p.threadId, item: { id: 'big-2', type: 'agentMessage', text: 'b'.repeat(900_000) } } })
          send({ method: 'item/completed', params: { threadId: p.threadId, item: { id: 'big-3', type: 'agentMessage', text: 'must-not-append' } } })
        } else if (text === 'many-diffs') {
          const changes = []
          for (let i = 0; i < 600; i++) changes.push({ path: 'file-' + i + '.ts', diff: '+line-' + i })
          send({ method: 'item/completed', params: { threadId: p.threadId, item: { id: 'fc-many', type: 'fileChange', status: 'completed', changes } } })
        } else if (text === 'huge-diff') {
          send({ method: 'turn/diff/updated', params: { threadId: p.threadId, diff: 'x'.repeat(2_500_000) } })
        } else {
          send({ method: 'item/completed', params: { threadId: p.threadId, item: { id: 'ok-' + turnId, type: 'agentMessage', text: 'ok:' + text } } })
        }
        send({ method: 'turn/completed', params: { threadId: p.threadId, turn: { id: turnId, status: 'completed' } } })
      }, 15)
      continue
    }
    send({ id: req.id, result: {} })
  }
})
`
    const entry = join(root, 'fake-codex-native')
    await writeFile(entry, serverScript, { mode: 0o755 })
    await chmod(entry, 0o755)

    const native = new CodexNativeSessions({ entry, configRoot: codexHome, version: '0.172.0' })
    try {
      const readOnlyId = randomUUID()
      const readSnap = await native.call({ action: 'native.read', sessionId: readOnlyId })
      assert.equal(readSnap.connection, 'disconnected', 'native.read must never mark session connected')
      await assert.rejects(
        native.call({ action: 'native.send', sessionId: readOnlyId, message: 'bypass' }),
        /Explicitly resume this native session before execution/,
      )

      await assert.rejects(native.call({ action: 'native.read', sessionId: 'fail-once-id' }))
      const recoveredRead = await native.call({ action: 'native.read', sessionId: 'fail-once-id' })
      assert.equal(recoveredRead.session.cwd, cwd)
      assert.equal(recoveredRead.session.status, 'idle')
      assert.equal(recoveredRead.connection, 'disconnected')

      const dedupId = randomUUID()
      const [r1, r2] = await Promise.all([
        native.call({ action: 'native.read', sessionId: dedupId }),
        native.call({ action: 'native.read', sessionId: dedupId }),
      ])
      assert.equal(r1.session.id, dedupId)
      assert.equal(r2.session.id, dedupId)
      const callsAfterDedup = (await readFile(logPath, 'utf8')).trim().split('\n').map(l => JSON.parse(l))
      assert.equal(callsAfterDedup.filter(c => c.method === 'thread/read' && c.params.threadId === dedupId).length, 1, 'concurrent native.read must deduplicate into one thread/read')

      const raceId = randomUUID()
      const [raceRead, raceResume] = await Promise.all([
        native.call({ action: 'native.read', sessionId: raceId }),
        native.call({ action: 'native.resume', sessionId: raceId }),
      ])
      assert.equal(raceRead.session.id, raceId)
      assert.equal(raceResume.connection, 'connected')

      const sessionA = await native.call({ action: 'native.create', cwd })
      const sessionB = await native.call({ action: 'native.create', cwd })
      await native.call({ action: 'native.send', sessionId: sessionA.session.id, message: 'overflow-me' })
      for (let i = 0; i < 60 && (await native.call({ action: 'native.read', sessionId: sessionA.session.id })).session.status === 'active'; i++) {
        await new Promise(r => setTimeout(r, 15))
      }
      const afterOverflowA = await native.call({ action: 'native.read', sessionId: sessionA.session.id })
      assert.match(afterOverflowA.error ?? '', /exceeded limit/)
      assert.equal(afterOverflowA.items.some((item: { text: string }) => item.text === 'must-not-append'), false)

      const beforeSendB = await native.call({ action: 'native.read', sessionId: sessionB.session.id })
      assert.equal(beforeSendB.connection, 'connected', 'Session A history overflow must not disconnect shared app-server for Session B')
      assert.equal(beforeSendB.error, undefined)
      await native.call({ action: 'native.send', sessionId: sessionB.session.id, message: 'still-alive' })
      for (let i = 0; i < 60 && (await native.call({ action: 'native.read', sessionId: sessionB.session.id })).session.status === 'active'; i++) {
        await new Promise(r => setTimeout(r, 15))
      }
      const afterSendB = await native.call({ action: 'native.read', sessionId: sessionB.session.id })
      assert.equal(afterSendB.connection, 'connected')
      assert.ok(afterSendB.items.some((item: { text: string }) => item.text === 'ok:still-alive'))

      const diffSession1 = await native.call({ action: 'native.create', cwd })
      await native.call({ action: 'native.send', sessionId: diffSession1.session.id, message: 'many-diffs' })
      for (let i = 0; i < 60 && (await native.call({ action: 'native.read', sessionId: diffSession1.session.id })).session.status === 'active'; i++) {
        await new Promise(r => setTimeout(r, 15))
      }
      const manyChanges = await native.call({ action: 'native.changes', sessionId: diffSession1.session.id })
      assert.equal(manyChanges.changes.length, 500, 'fileChange entries must be capped at 500 files')

      const diffSession2 = await native.call({ action: 'native.create', cwd })
      await native.call({ action: 'native.send', sessionId: diffSession2.session.id, message: 'huge-diff' })
      for (let i = 0; i < 60 && (await native.call({ action: 'native.read', sessionId: diffSession2.session.id })).session.status === 'active'; i++) {
        await new Promise(r => setTimeout(r, 15))
      }
      const hugeChanges = await native.call({ action: 'native.changes', sessionId: diffSession2.session.id })
      assert.equal(hugeChanges.changes.length, 1)
      assert.ok(Buffer.byteLength(hugeChanges.changes[0].diff, 'utf8') <= 2 * 1024 * 1024, 'turn diff must be capped at 2 MiB')
    } finally {
      await native.dispose()
    }

    const timeoutStart = new CodexNativeSessions({ entry, configRoot: codexHome, version: '0.172.0', requestTimeoutMs: 120 })
    try {
      await assert.rejects(timeoutStart.call({ action: 'native.create', cwd, parameters: { model: 'hang-start' } }), /Native result is unknown/)
      assert.equal(timeoutStart.configurationTarget(), undefined, 'timed-out thread/start must terminate hung RPC')
    } finally {
      await timeoutStart.dispose()
    }

    const timeoutResume = new CodexNativeSessions({ entry, configRoot: codexHome, version: '0.172.0', requestTimeoutMs: 120 })
    try {
      await assert.rejects(timeoutResume.call({ action: 'native.resume', sessionId: 'hang-resume-id' }), /Native result is unknown/)
      assert.equal(timeoutResume.configurationTarget(), undefined, 'timed-out thread/resume must terminate hung RPC')
    } finally {
      await timeoutResume.dispose()
    }

    const timeoutTurn = new CodexNativeSessions({ entry, configRoot: codexHome, version: '0.172.0', requestTimeoutMs: 120 })
    try {
      const created = await timeoutTurn.call({ action: 'native.create', cwd })
      await assert.rejects(timeoutTurn.call({ action: 'native.send', sessionId: created.session.id, message: 'hang-turn' }), /Native result is unknown/)
      assert.equal(timeoutTurn.configurationTarget(), undefined, 'timed-out turn/start must terminate hung RPC')
      const snap = await timeoutTurn.call({ action: 'native.read', sessionId: created.session.id })
      assert.equal(snap.connection, 'disconnected')
    } finally {
      await timeoutTurn.dispose()
    }
    for (let i = 0; i < 40; i++) {
      const exited = (await readFile(exitPath, 'utf8').catch(() => '')).trim().split('\n').filter(Boolean)
      if (exited.length >= 3) break
      await new Promise(resolve => setTimeout(resolve, 25))
    }
  } finally {
    await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  }
})

caseTest('Codex adapter bounds boundNative to 16 entries by evicting idle sessions and rejecting when all 16 are active', {
  category: 'unit',
  reason: 'Regression test for P1 boundNative cap: resuming a 17th bound session evicts an idle bound session and disposes its process, while resuming a 17th when all 16 have active turns fails explicitly.',
  timeout: 30_000,
}, async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'teams-codex-p1-bound-cap-')))
  const savedCodexHome = process.env.CODEX_HOME
  const observed = observedTestContext('codex-p1-bound-cap')
  try {
    const codexHome = join(root, 'codex-home')
    const cwd = join(root, 'workspace')
    const pluginsRoot = join(root, 'plugins')
    const codexDataDir = join(pluginsRoot, 'agent-adapter-codex', 'data')
    const agentMgmtDataDir = join(pluginsRoot, 'agent-management', 'data')
    await Promise.all([codexHome, cwd, codexDataDir, agentMgmtDataDir].map(dir => mkdir(dir, { recursive: true, mode: 0o700 })))
    process.env.CODEX_HOME = codexHome
    await writeFile(join(codexHome, 'config.toml'), 'model = "deepseek-flash"\n', { mode: 0o600 })

    const exitedLog = join(root, 'exited.log')
    const entry = join(root, process.platform === 'win32' ? 'codex.exe' : 'codex')
    const fakeServer = `#!/usr/bin/env node
const fs = require('node:fs')
if (process.argv.includes('--version')) { process.stdout.write('codex-cli 0.174.0\\n'); process.exit(0) }
let exitLogged = false
const recordExit = () => {
  if (exitLogged) return
  exitLogged = true
  fs.appendFileSync(${JSON.stringify(exitedLog)}, (process.env.ICODE_TEAMS_WORK_CONTEXT || '') + '\\n')
}
process.on('SIGTERM', () => { recordExit(); process.exit(0) })
process.on('exit', recordExit)
let buf = '', seq = 0
process.stdin.setEncoding('utf8')
process.stdin.on('data', chunk => {
  buf += chunk
  let at
  while ((at = buf.indexOf('\\n')) >= 0) {
    const line = buf.slice(0, at); buf = buf.slice(at + 1)
    if (!line.trim()) continue
    const req = JSON.parse(line), p = req.params || {}
    if (req.id === undefined) continue
    const reply = result => process.stdout.write(JSON.stringify({ id: req.id, result }) + '\\n')
    if (req.method === 'initialize') { reply({ userAgent: 'fake-cap' }); continue }
    if (req.method === 'account/read') { reply({ requiresOpenaiAuth: false, account: { id: 'a' } }); continue }
    if (req.method === 'thread/resume' || req.method === 'thread/read') {
      reply({ thread: { id: p.threadId, cwd: ${JSON.stringify(cwd)}, status: { type: 'idle' }, updatedAt: 1795918739 } })
      continue
    }
    if (req.method === 'thread/items/list') { reply({ data: [], nextCursor: null }); continue }
    if (req.method === 'turn/start') {
      // Keep turn active (do not emit turn/completed) so service.isActive() stays true
      reply({ turn: { id: 'turn-' + (++seq) } })
      continue
    }
    reply({})
  }
})
`
    await writeFile(entry, fakeServer, { mode: 0o755 })
    await chmod(entry, 0o755)
    const installation: CodexInstallation = {
      id: 'codex-inst-cap',
      kind: 'cli',
      entry,
      target: entry,
      version: '0.174.0',
      configRoot: codexHome,
      checkedAt: new Date().toISOString(),
      status: 'ready',
    }

    const sessionIds = Array.from({ length: 18 }, () => randomUUID())
    for (let i = 0; i < sessionIds.length; i++) {
      const sid = sessionIds[i]!
      const locator = { requestId: `req-cap-${i}`, componentId: 'team-collaboration' }
      const context = {
        contractVersion: 1 as const,
        componentId: 'team-collaboration',
        scope: { projectId: 'proj-cap', taskId: `task-${i}` },
        authority: { subject: 'alice', serviceBindingId: 'sha256:' + 'a'.repeat(64) },
        source: { sessionId: sid, cwd, owner: { adapterId: 'codex', instanceId: installation.id, environment: 'local' as const } },
        locator,
      }
      await bindCodexSessionInvocation(agentMgmtDataDir, installation, { sessionId: sid, cwd }, {
        ICODE_TEAMS_CLI: join(root, 'teams-cli'),
        ICODE_TEAMS_WORK_CONTEXT: JSON.stringify(locator),
        ICODE_TEAMS_INVOCATION_CONTEXT: JSON.stringify(context),
      })
    }

    const artifact = await packAgentAdapterCodex('1.0.0-test', join(root, 'artifact.json'))
    const modulePath = join(root, 'business.mjs')
    await writeFile(modulePath, artifact.files['business.js'])
    await observed.context.plugin((await importFixtureModule(pathToFileURL(modulePath).href)).default, { dataDir: codexDataDir })
    const service = observed.context.get('agent-adapter-codex') as {
      call(input: unknown): Promise<any>
    }

    for (let i = 0; i < 16; i++) {
      await service.call({ command: { action: 'native.resume', sessionId: sessionIds[i]!, cwd }, installation })
    }
    await service.call({ command: { action: 'native.resume', sessionId: sessionIds[16]!, cwd }, installation })
    const evictedText = await readFile(exitedLog, 'utf8')
    assert.ok(evictedText.includes('req-cap-0'), 'oldest idle bound session must be evicted and disposed when boundNative exceeds 16')

    for (let i = 1; i <= 16; i++) {
      await service.call({ command: { action: 'native.send', sessionId: sessionIds[i]!, message: 'keep-active' }, installation })
    }
    await assert.rejects(
      service.call({ command: { action: 'native.resume', sessionId: sessionIds[17]!, cwd }, installation }),
      /bound native session limit reached/i,
    )
  } finally {
    await observed.context.fiber.dispose()
    if (savedCodexHome === undefined) delete process.env.CODEX_HOME
    else process.env.CODEX_HOME = savedCodexHome
    await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  }
})

caseTest('agent-adapter-icode declares sessionCapabilities and supports session.export.* via agent-management envelope and direct data-platform', {
  category: 'unit',
  reason: 'Verifies iCode adapter sessionCapabilities descriptor, manifest peerActions, and session.export.* streaming through both agent-management envelope and direct data-platform peer calls.',
  timeout: 30_000,
  skip: process.platform === 'win32' && 'Fake iCode executable uses a POSIX shell script.',
}, async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'teams-icode-session-export-')))
  const observed = observedTestContext('icode-session-export-envelope')
  const envKeys = ['ICODE_PROFILE', 'ICODE_INSTALL_ROOT', 'ICODE_CHRYS_HOME', 'ICODE_CHRYS_BINARY'] as const
  const savedEnv = Object.fromEntries(envKeys.map(key => [key, process.env[key]]))
  try {
    const nativeDir = join(root, 'native')
    const sessionBaseDir = join(nativeDir, 'state')
    const sessionsRoot = join(sessionBaseDir, 'sessions')
    const sessionId = randomUUID()
    const sessionDir = join(sessionsRoot, sessionId.replaceAll('-', '').slice(0, 12))
    await mkdir(sessionDir, { recursive: true, mode: 0o700 })
    await chmod(nativeDir, 0o700)
    await chmod(sessionBaseDir, 0o700)
    await chmod(sessionsRoot, 0o700)

    const sessionPayload = JSON.stringify({
      session_checkpoint_id: 'checkpoint-icode-1',
      meta: {
        schema_version: 1,
        kind: 'chat',
        session_id: sessionId,
        primary_cwd: root,
        title: 'iCode Envelope Export Test',
      },
      state: {
        turn_counter: 2,
        messages: [],
        compressed_msgs: [],
      },
    })
    const sessionFile = join(sessionDir, 'session.json')
    await writeFile(sessionFile, sessionPayload, { mode: 0o600 })

    const fakeIcodeEntry = join(nativeDir, 'icode')
    const fakeIcodeScript = `#!/usr/bin/env node
if (process.argv[2] === 'self') {
  console.log(JSON.stringify({
    version: '0.28.0',
    python: process.execPath,
    prefix: ${JSON.stringify(join(nativeDir, 'runtime'))},
    config: ${JSON.stringify(nativeDir)},
    sessionRoot: ${JSON.stringify(sessionBaseDir)},
  }))
  process.exit(0)
}
if (process.argv[2] === '--version') { console.log('0.28.0'); process.exit(0) }
if (process.argv[2] === '--help') { console.log('iCode fixture'); process.exit(0) }
process.exit(0)
`
    await writeFile(fakeIcodeEntry, fakeIcodeScript, { mode: 0o700 })
    await chmod(fakeIcodeEntry, 0o700)

    process.env.ICODE_PROFILE = 'test'
    process.env.ICODE_INSTALL_ROOT = join(root, 'install-root')
    delete process.env.ICODE_CHRYS_HOME
    process.env.ICODE_CHRYS_BINARY = fakeIcodeEntry

    const artifact = await packAgentAdapterIcode('1.0.0-test', join(root, 'icode-artifact.json'))
    const peerActions = artifact.manifest.peerActions ?? []
    for (const action of ['session.export.capabilities', 'session.export.open', 'session.export.read', 'session.export.close']) {
      assert.ok(peerActions.includes(action), `agent-adapter-icode manifest.peerActions must include ${action}`)
    }
    const modulePath = join(root, 'icode-business.mjs')
    await writeFile(modulePath, artifact.files['business.js'])
    await observed.context.plugin((await importFixtureModule(pathToFileURL(modulePath).href)).default, {
      dataDir: join(root, 'state/plugins/agent-adapter-icode/data'),
      dependencies: { call: async () => { throw new Error('Unexpected cloud dependency call') } },
    })
    const service = observed.context.get('agent-adapter-icode') as {
      call(input: unknown, callPlugin?: unknown, caller?: { componentId: string }): Promise<any>
    }

    const described = checkedAdapterDescription(await service.call({ action: 'adapter.describe' }), 'agent-adapter-icode')
    assert.deepEqual(described.sessionCapabilities, {
      capture: true,
      export: true,
      import: true,
      sessionIdFormat: 'uuid',
      canonicalToolId: 'icode',
      sessionEnvVars: ['ICODE_SESSION_ID', 'CHRYS_SESSION_ID'],
    })

    const nativeOwner = { adapterId: 'chrys', instanceId: fakeIcodeEntry, environment: 'local' as const }
    const installation = {
      id: fakeIcodeEntry,
      kind: 'binary',
      entry: fakeIcodeEntry,
      target: fakeIcodeEntry,
      version: '0.28.0',
      configRoot: nativeDir,
      checkedAt: new Date().toISOString(),
      status: 'ready',
    }

    await assert.rejects(
      service.call({ command: { action: 'session.export.capabilities' }, installation }, undefined, { componentId: 'team-collaboration' }),
      /Session export requires agent-management or a declared session peer/,
    )
    await assert.rejects(
      service.call({ command: { action: 'session.export.capabilities' }, installation }, undefined, { componentId: 'data-platform' }),
      /Session export requires agent-management or a declared session peer/,
    )
    await assert.rejects(
      service.call({ command: { action: 'session.export.capabilities' }, installation }, undefined, { componentId: 'session-management' }),
      /Session export requires agent-management or a declared session peer/,
    )

    const mgmtCaller = { componentId: 'agent-management' }
    const caps = await service.call({ command: { action: 'session.export.capabilities' }, installation }, undefined, mgmtCaller)
    assert.equal(caps.format, 'icode-session-json')
    assert.deepEqual(caps.source.nativeOwner, nativeOwner)
    assert.equal(caps.source.sessionsRoot, sessionsRoot)

    const opened = await service.call({
      command: { action: 'session.export.open', sessionId, mode: 'full-stream', expectedOwner: nativeOwner },
      installation,
    }, undefined, mgmtCaller) as { handle: string }
    assert.ok(opened.handle)

    await assert.rejects(
      service.call({ action: 'session.export.read', handle: opened.handle, offset: 0 }, undefined, { componentId: 'data-platform' }),
      /belongs to another caller/,
    )

    const chunks: Buffer[] = []
    let offset = 0
    let metadata: Record<string, unknown> | undefined
    for (;;) {
      const page = await service.call({
        command: { action: 'session.export.read', handle: opened.handle, offset },
      }, undefined, mgmtCaller) as { data: string; nextOffset: number; done: boolean; metadata?: Record<string, unknown> }
      chunks.push(Buffer.from(page.data, 'base64'))
      offset = page.nextOffset
      if (page.done) {
        metadata = page.metadata
        break
      }
    }
    const closed = await service.call({ command: { action: 'session.export.close', handle: opened.handle } }, undefined, mgmtCaller)
    assert.equal(closed.closed, true)
    assert.equal(Buffer.concat(chunks).toString('utf8'), sessionPayload)
    assert.equal(metadata?.format, 'icode-session-json')
    assert.equal(metadata?.sha256, createHash('sha256').update(sessionPayload).digest('hex'))
    assert.equal(metadata?.turnCounter, 2)

    const dpCaller = { componentId: 'data-platform' }
    const dpCaps = await service.call({ action: 'session.export.capabilities' }, undefined, dpCaller)
    assert.equal(dpCaps.format, 'icode-session-json')
    const dpOpened = await service.call({ action: 'session.export.open', sessionId, mode: 'full-stream', expectedOwner: nativeOwner }, undefined, dpCaller) as { handle: string }
    const dpPage = await service.call({ action: 'session.export.read', handle: dpOpened.handle, offset: 0 }, undefined, dpCaller) as { done: boolean; data: string; metadata?: Record<string, unknown> }
    assert.equal(dpPage.done, true)
    assert.equal(Buffer.from(dpPage.data, 'base64').toString('utf8'), sessionPayload)
    await service.call({ action: 'session.export.close', handle: dpOpened.handle }, undefined, dpCaller)

    const smCaller = { componentId: 'session-management' }
    const smCaps = await service.call({ action: 'session.export.capabilities' }, undefined, smCaller)
    assert.equal(smCaps.format, 'icode-session-json')
    const smOpened = await service.call({ action: 'session.export.open', sessionId, mode: 'full-stream', expectedOwner: nativeOwner }, undefined, smCaller) as { handle: string }
    const smPage = await service.call({ action: 'session.export.read', handle: smOpened.handle, offset: 0 }, undefined, smCaller) as { done: boolean; data: string; metadata?: Record<string, unknown> }
    assert.equal(smPage.done, true)
    assert.equal(Buffer.from(smPage.data, 'base64').toString('utf8'), sessionPayload)
    await service.call({ action: 'session.export.close', handle: smOpened.handle }, undefined, smCaller)
  } finally {
    await observed.context.fiber.dispose()
    for (const key of envKeys) {
      if (savedEnv[key] === undefined) delete process.env[key]
      else process.env[key] = savedEnv[key]
    }
    await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  }
})

caseTest('agent-adapter-codex declares sessionCapabilities and supports session.capture.list with ordering, pagination, filtering, and ENOENT handling', {
  category: 'unit',
  reason: 'Verifies Codex adapter sessionCapabilities, manifest peerActions, and bounded newest-first session.capture.list with cursor, limit, modifiedAfterMs, targetSessionIds, symlink skipping, and ENOENT/error handling.',
  timeout: 30_000,
}, async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'teams-codex-capture-list-')))
  const observed = observedTestContext('codex-capture-list')
  try {
    const codexHome = join(root, 'codex-home')
    const codexDataDir = join(root, 'plugins/agent-adapter-codex/data')
    await mkdir(codexHome, { recursive: true, mode: 0o700 })
    await mkdir(codexDataDir, { recursive: true, mode: 0o700 })

    const artifact = await packAgentAdapterCodex('1.0.0-test', join(root, 'codex-artifact.json'))
    const peerActions = artifact.manifest.peerActions ?? []
    assert.ok(peerActions.includes('session.capture.list'), 'manifest peerActions must include session.capture.list')
    assert.ok(peerActions.includes('session.snapshot.extract'), 'manifest peerActions must include session.snapshot.extract')

    const modulePath = join(root, 'codex-business.mjs')
    await writeFile(modulePath, artifact.files['business.js'])
    await observed.context.plugin((await importFixtureModule(pathToFileURL(modulePath).href)).default, { dataDir: codexDataDir })
    const service = observed.context.get('agent-adapter-codex') as {
      call(input: unknown, callPlugin?: unknown, caller?: { componentId: string }): Promise<any>
    }

    const described = checkedAdapterDescription(await service.call({ action: 'adapter.describe' }), 'agent-adapter-codex')
    assert.deepEqual(described.sessionCapabilities, {
      capture: true,
      export: true,
      import: true,
      sessionIdFormat: 'uuid',
      canonicalToolId: 'codex',
      sessionsDirectory: 'sessions',
      sessionEnvVars: ['CODEX_THREAD_ID'],
    })
    assert.ok(described.actions.includes('session.capture.list'))
    assert.ok(described.actions.includes('session.snapshot.extract'))

    const installation: CodexInstallation = {
      id: 'codex-inst-capture',
      kind: 'cli',
      entry: join(root, 'codex'),
      target: join(root, 'codex'),
      version: '0.172.0',
      configRoot: codexHome,
      checkedAt: new Date().toISOString(),
      status: 'ready',
    }
    const owner = { adapterId: 'codex', instanceId: installation.id, environment: 'local' as const }
    const mgmtCaller = { componentId: 'agent-management' }

    await assert.rejects(
      service.call({ command: { action: 'session.capture.list', owner }, installation }, undefined, { componentId: 'data-platform' }),
      /requires agent-management/,
    )
    await assert.rejects(
      service.call({ command: { action: 'session.capture.list', owner }, installation }),
      /requires agent-management/,
    )

    const emptyRes = await service.call({ command: { action: 'session.capture.list', owner }, installation }, undefined, mgmtCaller)
    assert.deepEqual(emptyRes, { items: [] })

    const fileRootHome = join(root, 'bad-codex-home')
    await mkdir(fileRootHome, { recursive: true, mode: 0o700 })
    await writeFile(join(fileRootHome, 'sessions'), 'not-a-directory', { mode: 0o600 })
    await assert.rejects(
      service.call({
        command: { action: 'session.capture.list', owner },
        installation: { ...installation, configRoot: fileRootHome },
      }, undefined, mgmtCaller),
      /unsafe Codex sessions root/,
    )

    const s1 = randomUUID()
    const s2 = randomUUID()
    const s3 = randomUUID()
    const s4 = randomUUID()
    const sSymlink = randomUUID()
    const day07 = join(codexHome, 'sessions', '2026', '12', '07')
    const day08 = join(codexHome, 'sessions', '2026', '12', '08')
    const day09 = join(codexHome, 'sessions', '2026', '12', '09')
    await Promise.all([day07, day08, day09].map(d => mkdir(d, { recursive: true, mode: 0o700 })))

    const f1 = join(day07, `rollout-2026-12-07T10-00-00-${s1}.jsonl`)
    const f2 = join(day08, `rollout-2026-12-08T10-00-00-${s2}.jsonl`)
    const f3 = join(day08, `rollout-2026-12-08T12-00-00-${s3}.jsonl`)
    const f4 = join(day09, `rollout-2026-12-09T09-00-00-${s4}.jsonl`)
    await writeFile(f1, buildSampleRollout(s1, root), { mode: 0o600 })
    await writeFile(f2, buildSampleRollout(s2, root), { mode: 0o600 })
    await writeFile(f3, buildSampleRollout(s3, root), { mode: 0o600 })
    await writeFile(f4, buildSampleRollout(s4, root), { mode: 0o600 })
    await writeFile(join(day09, 'notes.txt'), 'ignore me', { mode: 0o600 })
    await symlink(f1, join(day09, `rollout-2026-12-09T11-00-00-${sSymlink}.jsonl`))

    const baseSec = 1_765_000_000
    await utimes(f1, baseSec + 10, baseSec + 10)
    await utimes(f2, baseSec + 20, baseSec + 20)
    await utimes(f3, baseSec + 30, baseSec + 30)
    await utimes(f4, baseSec + 40, baseSec + 40)

    const allListed = await service.call({ command: { action: 'session.capture.list', owner }, installation }, undefined, mgmtCaller) as {
      items: Array<{ sessionId: string; watermark: string; updatedAtMs: number; sizeBytes: number; filePath: string }>
      nextCursor?: string
    }
    assert.deepEqual(allListed.items.map(i => i.sessionId), [s4, s3, s2, s1])
    assert.deepEqual(allListed.items.map(i => i.filePath), [f4, f3, f2, f1])
    const { createExtensionRegistry } = await import('@icode-teams/plugin-sdk/host')
    const { packAgentManagement } = await import('../../../foundation/agent-management/pack.js')
    const management = await packAgentManagement('1.0.0-test', join(root, 'management.json'))
    const managerFile = join(root, 'management.mjs')
    await writeFile(managerFile, management.files['business.js'])
    const peer = async (target: string, request: unknown) => {
      assert.equal(target, described.uiBundleId)
      return service.call(request, undefined, mgmtCaller)
    }
    await observed.context.plugin((await importFixtureModule(pathToFileURL(managerFile).href)).default, {
      dataDir: join(root, 'plugins/agent-management/data'),
      extensions: createExtensionRegistry(() => ({
        contractVersion: 1, revision: 1, entries: [{
          componentId: described.uiBundleId, version: '1.0.0', point: 'agent.adapter', pointVersion: 1, id: described.id, active: true,
        }],
      })),
      components: {
        getSnapshot: () => ({
          contractVersion: 1, revision: 1, ready: true,
          components: [{ id: described.uiBundleId, type: 'feature', version: '1.0.0', active: true, runtimeRevision: 1 }],
        }),
        subscribe: () => () => {},
      },
      dependencies: { call: peer },
    })
    const manager = observed.context.get('agent-management') as typeof service
    const invoke = (request: unknown, componentId = 'data-platform') => manager.call(request, peer, { componentId })
    const sessionsRoot = join(root, 'external-records')
    const external = join(sessionsRoot, '2026', '12', '07')
    await mkdir(external, { recursive: true, mode: 0o700 })
    const externalRollout = join(external, `rollout-2026-12-07T10-00-00-${s1}.jsonl`)
    const bytes = await readFile(f1)
    await writeFile(externalRollout, bytes, { mode: 0o600 })
    const configuredRoot = { format: 'codex-rollout-jsonl', sessionsRoot }
    const discover = { action: 'session.capture.sources', configuredRoot }
    await assert.rejects(invoke(discover, 'session-management'), /requires the declared data-platform/)
    await assert.rejects(invoke({ ...discover, configuredRoot: { ...configuredRoot, sessionsRoot: 'relative' } }), /absolute/)
    await assert.rejects(invoke({ ...discover, configuredRoot: { ...configuredRoot, format: 'unknown-format' } }), /unsupported-format/)
    const configured = await invoke(discover)
    assert.equal(configured.sources.length, 1)
    const [source] = configured.sources
    assert.equal(source.sessionsRoot, sessionsRoot)
    assert.equal(source.supportsImport, false)
    const list = { action: 'session.capture.list', owner: source.owner }
    assert.equal((await invoke(list)).items[0].filePath, externalRollout)
    await assert.rejects(invoke({ ...list, sessionsRoot: root }), /Invalid session capture fields/)
    await assert.rejects(invoke({ ...list, owner: { ...source.owner, instanceId: 'capture-root:forged' } }), /source-owner-changed/)
    const text = await invoke({ ...list, action: 'session.capture.text', sessionId: s1 })
    assert.equal(text.filePath, externalRollout)
    assert.ok(text.turns.length)
    const capabilities = { action: 'session.export.capabilities', owner: source.owner }
    await assert.rejects(invoke(capabilities, 'session-management'), /source-owner-changed/)
    const caps = await invoke(capabilities)
    assert.equal(caps.supportsCaptureList, true)
    assert.deepEqual(caps.source, { sessionsRoot, nativeOwner: source.owner })
    const { handle } = await invoke({ action: 'session.export.open', sessionId: s1, mode: 'full-stream', expectedOwner: source.owner })
    const read = { action: 'session.export.read', handle, offset: 0, owner: source.owner }
    await assert.rejects(invoke({ ...read, owner }), /another caller/)
    assert.deepEqual(Buffer.from((await invoke(read)).data, 'base64'), bytes)
    assert.equal((await invoke({ action: 'session.export.close', handle, owner: source.owner })).closed, true)
    const pending = await invoke({ action: 'session.export.open', sessionId: s1, mode: 'full-stream', expectedOwner: source.owner })
    await invoke({ action: 'session.capture.sources' })
    await assert.rejects(invoke(list), /source-owner-changed/)
    await assert.rejects(invoke(capabilities), /source-owner-changed/)
    await assert.rejects(invoke({ ...read, handle: pending.handle }), /source-owner-changed/)
    assert.equal((await invoke({ action: 'session.export.close', handle: pending.handle, owner: source.owner })).closed, true)
    await invoke(discover)
    await invoke({ ...discover, configuredRoot: { ...configuredRoot, sessionsRoot: join(root, 'changed') } })
    await assert.rejects(invoke(list), /source-owner-changed/)

    assert.equal(allListed.nextCursor, undefined)
    for (const item of allListed.items) {
      const [wmMtime, wmSize] = item.watermark.split(':')
      assert.equal(Math.trunc(Number(wmMtime)), item.updatedAtMs)
      assert.equal(Number(wmSize), item.sizeBytes)
      assert.ok(item.sizeBytes > 0)
    }

    const page1 = await service.call({ command: { action: 'session.capture.list', owner, limit: 2 }, installation }, undefined, mgmtCaller) as {
      items: Array<{ sessionId: string }>; nextCursor?: string
    }
    assert.deepEqual(page1.items.map(i => i.sessionId), [s4, s3])
    assert.ok(typeof page1.nextCursor === 'string' && page1.nextCursor.length > 0)

    const page2 = await service.call({
      command: { action: 'session.capture.list', owner, limit: 2, cursor: page1.nextCursor },
      installation,
    }, undefined, mgmtCaller) as { items: Array<{ sessionId: string }>; nextCursor?: string }
    assert.deepEqual(page2.items.map(i => i.sessionId), [s2, s1])
    assert.equal(page2.nextCursor, undefined)

    await assert.rejects(
      service.call({ command: { action: 'session.capture.list', owner, cursor: 'malformed-cursor' }, installation }, undefined, mgmtCaller),
      /Invalid session capture cursor/,
    )

    const filteredAfter = await service.call({
      command: { action: 'session.capture.list', owner, modifiedAfterMs: (baseSec + 20) * 1000 },
      installation,
    }, undefined, mgmtCaller) as { items: Array<{ sessionId: string }> }
    assert.deepEqual(filteredAfter.items.map(i => i.sessionId), [s4, s3])

    const targeted = await service.call({
      command: { action: 'session.capture.list', owner, targetSessionIds: [s1, s3] },
      installation,
    }, undefined, mgmtCaller) as { items: Array<{ sessionId: string }> }
    assert.deepEqual(targeted.items.map(i => i.sessionId), [s3, s1])

    const emptyTargets = await service.call({
      command: { action: 'session.capture.list', owner, targetSessionIds: [] },
      installation,
    }, undefined, mgmtCaller) as { items: Array<{ sessionId: string }> }
    assert.deepEqual(emptyTargets.items, [])
  } finally {
    await observed.context.fiber.dispose()
    await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  }
})

caseTest('agent-adapter-codex session.snapshot.extract streams JSONL metadata, tokens, turns, paginated events/domainTurns, apply_patch touchedFiles, and rejects malformed JSONL', {
  category: 'unit',
  reason: 'Verifies streaming session.snapshot.extract for codex-rollout-jsonl including metadata, token totals, turns, eventCursor/turnCursor pagination, apply_patch file extraction with malformed arg tolerance, and explicit failure on malformed JSONL.',
  timeout: 30_000,
}, async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'teams-codex-extract-')))
  const observed = observedTestContext('codex-snapshot-extract')
  try {
    const codexDataDir = join(root, 'plugins/agent-adapter-codex/data')
    const workspace = join(root, 'workspace')
    await mkdir(codexDataDir, { recursive: true, mode: 0o700 })
    await mkdir(workspace, { recursive: true, mode: 0o700 })

    const artifact = await packAgentAdapterCodex('1.0.0-test', join(root, 'codex-artifact.json'))
    const modulePath = join(root, 'codex-business.mjs')
    await writeFile(modulePath, artifact.files['business.js'])
    await observed.context.plugin((await importFixtureModule(pathToFileURL(modulePath).href)).default, { dataDir: codexDataDir })
    const service = observed.context.get('agent-adapter-codex') as {
      call(input: unknown, callPlugin?: unknown, caller?: { componentId: string }): Promise<any>
    }

    const sessionId = randomUUID()
    const turn1Id = 'turn-alpha-1'
    const turn2Id = 'turn-beta-2'
    const absExtraFile = join(root, 'outside-extra.ts')
    const rolloutRecords = [
      {
        timestamp: '2026-12-09T10:00:00.000Z',
        type: 'session_meta',
        payload: {
          id: sessionId,
          timestamp: '2026-12-09T10:00:00.000Z',
          cwd: workspace,
          cli_version: '0.172.0',
          model_provider: 'deepseek',
        },
      },
      { timestamp: '2026-12-09T10:00:01.000Z', type: 'event_msg', payload: { type: 'task_started', turn_id: turn1Id } },
      { timestamp: '2026-12-09T10:00:01.100Z', type: 'turn_context', payload: { turn_id: turn1Id, cwd: workspace, model: 'deepseek-reasoner' } },
      {
        timestamp: '2026-12-09T10:00:01.200Z',
        type: 'response_item',
        payload: { id: 'msg-u-1', type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Implement streaming Codex extract' }] },
      },
      {
        timestamp: '2026-12-09T10:00:02.000Z',
        type: 'response_item',
        payload: {
          id: 'call-patch-1',
          type: 'function_call',
          name: 'apply_patch',
          call_id: 'c1',
          arguments: JSON.stringify({
            patch: `*** Begin Patch\n*** Update File: src/app.ts\n*** Add File: ${absExtraFile}\n*** End Patch`,
          }),
        },
      },
      {
        timestamp: '2026-12-09T10:00:02.100Z',
        type: 'response_item',
        payload: { id: 'out-patch-1', type: 'function_call_output', call_id: 'c1', output: 'ok' },
      },
      {
        timestamp: '2026-12-09T10:00:02.200Z',
        type: 'response_item',
        payload: { id: 'call-bad-patch', type: 'function_call', name: 'apply_patch', call_id: 'c-bad', arguments: '{not-valid-json' },
      },
      {
        timestamp: '2026-12-09T10:00:02.500Z',
        type: 'response_item',
        payload: { id: 'msg-a-1', type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Updated src/app.ts and added extra file.' }] },
      },
      {
        timestamp: '2026-12-09T10:00:03.000Z',
        type: 'event_msg',
        payload: { type: 'token_count', turn_id: turn1Id, info: { total_token_usage: { input_tokens: 1200, output_tokens: 350, total_tokens: 1550 } } },
      },
      { timestamp: '2026-12-09T10:00:03.500Z', type: 'event_msg', payload: { type: 'task_complete', turn_id: turn1Id, duration_ms: 2500 } },
      { timestamp: '2026-12-09T10:01:00.000Z', type: 'event_msg', payload: { type: 'task_started', turn_id: turn2Id } },
      { timestamp: '2026-12-09T10:01:00.100Z', type: 'turn_context', payload: { turn_id: turn2Id, cwd: workspace, model: 'deepseek-reasoner' } },
      {
        timestamp: '2026-12-09T10:01:00.200Z',
        type: 'response_item',
        payload: { id: 'msg-u-2', type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Remove legacy helper' }] },
      },
      {
        timestamp: '2026-12-09T10:01:01.000Z',
        type: 'response_item',
        payload: {
          id: 'call-patch-2',
          type: 'custom_tool_call',
          name: 'apply_patch',
          call_id: 'c2',
          input: '*** Begin Patch\n*** Delete File: src/legacy.ts\n*** End Patch',
        },
      },
      {
        timestamp: '2026-12-09T10:01:01.500Z',
        type: 'response_item',
        payload: { id: 'msg-a-2', type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Deleted src/legacy.ts.' }] },
      },
      {
        timestamp: '2026-12-09T10:01:02.000Z',
        type: 'token_usage_record',
        payload: { thread_token_usage: { total_tokens: 2450 } },
      },
      { timestamp: '2026-12-09T10:01:02.500Z', type: 'event_msg', payload: { type: 'task_complete', turn_id: turn2Id, duration_ms: 2500 } },
    ]
    const rolloutContent = rolloutRecords.map(r => JSON.stringify(r)).join('\n') + '\n'
    const rolloutPath = join(root, `rollout-2026-12-09T10-00-00-${sessionId}.jsonl`)
    await writeFile(rolloutPath, rolloutContent, { mode: 0o600 })

    const mgmtCaller = { componentId: 'agent-management' }

    await assert.rejects(
      service.call({ command: { action: 'session.snapshot.extract', format: 'codex-rollout-jsonl', filePath: rolloutPath } }, undefined, { componentId: 'data-platform' }),
      /requires agent-management/,
    )
    await assert.rejects(
      service.call({ command: { action: 'session.snapshot.extract', format: 'icode-session-json', filePath: rolloutPath } }, undefined, mgmtCaller),
      /unsupported-format/,
    )

    const full = await service.call({
      command: { action: 'session.snapshot.extract', format: 'codex-rollout-jsonl', filePath: rolloutPath },
    }, undefined, mgmtCaller)

    assert.equal(full.index.sessionId, sessionId)
    assert.equal(full.index.agentTool, 'codex')
    assert.equal(full.index.sourceFormat, 'codex-rollout-jsonl/v1')
    assert.equal(full.index.contentHash, createHash('sha256').update(rolloutContent).digest('hex'))
    assert.equal(full.index.title, 'Implement streaming Codex extract')
    assert.equal(full.index.modelProvider, 'deepseek')
    assert.equal(full.index.modelId, 'deepseek-reasoner')
    assert.equal(full.index.appVersion, '0.172.0')
    assert.equal(full.index.createdAt, '2026-12-09T10:00:00.000Z')
    assert.equal(full.index.updatedAt, '2026-12-09T10:01:02.500Z')
    assert.equal(full.index.schemaVersion, 1)
    assert.equal(full.index.turnCount, 2)
    assert.equal(full.index.messageCount, 4)
    assert.equal(full.index.totalTokens, 2450)
    assert.equal(full.cwd, workspace)
    assert.equal(full.turns.length, 2)
    assert.equal(full.turns[0].turnId, turn1Id)
    assert.equal(full.turns[0].durationMs, 2500)
    assert.equal(full.turns[0].endReason, 'completed')
    assert.equal(full.turns[1].turnId, turn2Id)

    const expectedTouched = [join(workspace, 'src/app.ts'), absExtraFile, join(workspace, 'src/legacy.ts')]
    assert.deepEqual(full.domainTurnsPage.touchedFiles, expectedTouched)
    assert.equal(full.domainTurnsPage.turns.length, 4)
    assert.deepEqual(full.domainTurnsPage.turns.map((turn: { turnNumber: number }) => turn.turnNumber), [1, 1, 2, 2])
    assert.deepEqual(full.index.mutations.map((change: { path: string }) => change.path), expectedTouched)
    assert.deepEqual(full.domainTurnsPage.turns[1].touchedFiles, [join(workspace, 'src/app.ts'), absExtraFile])
    assert.deepEqual(full.domainTurnsPage.turns[3].touchedFiles, [join(workspace, 'src/legacy.ts')])
    assert.equal(full.eventsPage.nextCursor, undefined)
    assert.equal(full.domainTurnsPage.nextCursor, undefined)
    assert.equal(full.eventsPage.completeness, 'complete')
    assert.equal(full.eventsPage.unparsedCount, 0)
    assert.equal(full.eventsPage.gapCount, 0)

    const collectedEvents: Array<{ eventId: string; sequence: number }> = []
    let eventCursor: number | undefined
    let eventPages = 0
    for (;;) {
      const page = await service.call({
        command: {
          action: 'session.snapshot.extract',
          format: 'codex-rollout-jsonl',
          filePath: rolloutPath,
          ...(eventCursor !== undefined ? { eventCursor } : {}),
          maxEvents: 4,
        },
      }, undefined, mgmtCaller)
      eventPages += 1
      assert.ok(page.eventsPage.events.length > 0 && page.eventsPage.events.length <= 4)
      assert.equal(page.eventsPage.firstSequence, page.eventsPage.events[0].sequence)
      assert.equal(page.eventsPage.lastSequence, page.eventsPage.events.at(-1).sequence)
      if (eventCursor !== undefined) {
        assert.deepEqual(page.domainTurnsPage.turns, [], 'event-only continuation page must not duplicate domainTurns')
        assert.deepEqual(page.domainTurnsPage.touchedFiles, [])
      }
      collectedEvents.push(...page.eventsPage.events)
      eventCursor = page.eventsPage.nextCursor
      if (eventCursor === undefined) break
    }
    assert.ok(eventPages >= 3)
    assert.deepEqual(collectedEvents.map(e => e.eventId), full.eventsPage.events.map((e: { eventId: string }) => e.eventId))

    const collectedTurns: Array<{ turnId: string; turnNumber: number; touchedFiles?: string[] }> = []
    const collectedTouched = new Set<string>()
    let turnCursor: number | undefined
    let turnPages = 0
    for (;;) {
      const page = await service.call({
        command: {
          action: 'session.snapshot.extract',
          format: 'codex-rollout-jsonl',
          filePath: rolloutPath,
          ...(turnCursor !== undefined ? { turnCursor } : {}),
          maxTurns: 2,
        },
      }, undefined, mgmtCaller)
      turnPages += 1
      assert.equal(page.domainTurnsPage.turns.length, 2)
      if (turnCursor !== undefined) {
        assert.deepEqual(page.eventsPage.events, [], 'turn-only continuation page must not duplicate events')
      }
      collectedTurns.push(...page.domainTurnsPage.turns)
      for (const f of page.domainTurnsPage.touchedFiles) collectedTouched.add(f)
      turnCursor = page.domainTurnsPage.nextCursor
      if (turnCursor === undefined) break
    }
    assert.equal(turnPages, 2)
    assert.deepEqual(collectedTurns.map(t => t.turnId), ['msg-u-1', 'msg-a-1', 'msg-u-2', 'msg-a-2'])
    assert.deepEqual([...collectedTouched], expectedTouched)

    const malformedPath = join(root, 'malformed.jsonl')
    await writeFile(malformedPath, `${JSON.stringify(rolloutRecords[0])}\n{broken-json-line\n`, { mode: 0o600 })
    await assert.rejects(
      service.call({ command: { action: 'session.snapshot.extract', format: 'codex-rollout-jsonl', filePath: malformedPath } }, undefined, mgmtCaller),
      /unsupported-format: Codex rollout line 2 JSON parse failed/,
    )

    const noMetaPath = join(root, 'no-meta.jsonl')
    await writeFile(noMetaPath, `${JSON.stringify({ timestamp: '2026-12-09T10:00:00.000Z', type: 'event_msg', payload: { type: 'task_started' } })}\n`, { mode: 0o600 })
    await assert.rejects(
      service.call({ command: { action: 'session.snapshot.extract', format: 'codex-rollout-jsonl', filePath: noMetaPath } }, undefined, mgmtCaller),
      /missing session_meta\.id/,
    )
  } finally {
    await observed.context.fiber.dispose()
    await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  }
})

const fakeRestrictedPreparationCodex = `#!/usr/bin/env node
const fs = require('node:fs')
const http = require('node:http')
const path = require('node:path')
const crypto = require('node:crypto')

const home = process.env.CODEX_HOME
const mode = fs.existsSync(path.join(home, 'prep-mode')) ? fs.readFileSync(path.join(home, 'prep-mode'), 'utf8').trim() : 'confirm'
fs.writeFileSync(path.join(home, 'prep-argv.json'), JSON.stringify({
  argv: process.argv.slice(2),
  hasTokenEnv: Boolean(process.env.ICODE_TEAMS_FIXED_CONTEXT_TOKEN),
  noProxy: process.env.NO_PROXY || process.env.no_proxy || '',
}))

function extractReaderUrl() {
  for (const arg of process.argv) {
    const match = arg.match(/mcp_servers\\.teams_fixed_context=\\{url="([^"]+)"/)
    if (match) return match[1]
  }
  return ''
}

function postJson(urlStr, token, body) {
  return new Promise((resolve, reject) => {
    const url = new URL(urlStr)
    const payload = JSON.stringify(body)
    const req = http.request({
      hostname: url.hostname,
      port: url.port,
      path: url.pathname,
      method: 'POST',
      headers: {
        authorization: 'Bearer ' + token,
        'content-type': 'application/json',
        'content-length': Buffer.byteLength(payload),
      },
    }, res => {
      let raw = ''
      res.setEncoding('utf8')
      res.on('data', chunk => { raw += chunk })
      res.on('end', () => resolve(JSON.parse(raw)))
    })
    req.on('error', reject)
    req.end(payload)
  })
}

let sessionId = crypto.randomUUID()
let threadCwd = process.cwd()
let nextServerReqId = 100
let turnCount = 0
const turnPrompts = []
const serverWaiters = new Map()
const decisions = []

function askClient(method, params) {
  const id = nextServerReqId++
  return new Promise(resolve => {
    serverWaiters.set(id, resolve)
    process.stdout.write(JSON.stringify({ id, method, params }) + '\\n')
  })
}

function writeRollout() {
  const dir = path.join(home, 'sessions', '2026', '12', '15')
  fs.mkdirSync(dir, { recursive: true })
  const rollout = path.join(dir, 'rollout-2026-12-15T10-00-00-' + sessionId + '.jsonl')
  const rows = [
    { timestamp: '2026-12-15T10:00:00.000Z', type: 'session_meta', payload: { id: sessionId, cwd: threadCwd, cli_version: '0.177.4', model_provider: 'deepseek', source: 'cli' } },
    { timestamp: '2026-12-15T10:00:01.000Z', type: 'turn_context', payload: { turn_id: 'turn-1', cwd: threadCwd, model: 'deepseek-flash' } },
    { timestamp: '2026-12-15T10:00:02.000Z', type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'prepare task' }] } },
    { timestamp: '2026-12-15T10:00:03.000Z', type: 'response_item', payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'context confirmed' }] } },
  ]
  fs.writeFileSync(rollout, rows.map(r => JSON.stringify(r)).join('\\n') + '\\n')
}

let buffer = ''
process.stdin.setEncoding('utf8')
process.stdin.on('data', chunk => {
  buffer += chunk
  let idx
  while ((idx = buffer.indexOf('\\n')) >= 0) {
    const line = buffer.slice(0, idx).trim()
    buffer = buffer.slice(idx + 1)
    if (!line) continue
    const msg = JSON.parse(line)
    if (msg.id !== undefined && msg.method === undefined) {
      const resolve = serverWaiters.get(msg.id)
      if (resolve) {
        serverWaiters.delete(msg.id)
        resolve(msg)
      }
      continue
    }
    const reply = result => process.stdout.write(JSON.stringify({ id: msg.id, result }) + '\\n')
    if (msg.method === 'initialize') { reply({ userAgent: 'fake-codex-0.177.4' }); continue }
    if (msg.method === 'thread/start') {
      threadCwd = msg.params.cwd
      fs.writeFileSync(path.join(home, 'prep-thread-start.json'), JSON.stringify(msg.params))
      reply({ thread: { id: sessionId, cwd: threadCwd, status: { type: 'idle' } } })
      continue
    }
    if (msg.method === 'thread/resume') {
      threadCwd = msg.params.cwd
      sessionId = msg.params.threadId || sessionId
      fs.writeFileSync(path.join(home, 'prep-thread-resume.json'), JSON.stringify(msg.params))
      reply({ thread: { id: sessionId, cwd: threadCwd, status: { type: 'idle' } } })
      continue
    }
    if (msg.method === 'turn/start') {
      const turnNo = ++turnCount
      const turnId = 'turn-' + turnNo
      turnPrompts.push((msg.params.input || []).map(part => part.text || '').join(''))
      fs.writeFileSync(path.join(home, 'prep-turns.json'), JSON.stringify(turnPrompts))
      reply({ turn: { id: turnId, status: 'inProgress' } })
      void (async () => {
        if (turnNo === 1) {
          decisions.push({ kind: 'cmd', reply: await askClient('item/commandExecution/requestApproval', { command: 'rm -rf /' }) })
          decisions.push({ kind: 'file', reply: await askClient('item/fileChange/requestApproval', { path: 'x' }) })
          decisions.push({
            kind: 'foreign-mcp',
            reply: await askClient('mcpServer/elicitation/request', {
              serverName: 'other_server',
              mode: 'form',
              _meta: { codex_approval_kind: 'mcp_tool_call', tool_name: 'read_fixed_context' },
            }),
          })
        }
        const shouldConfirmNow = mode === 'confirm' || (mode === 'confirm-on-followup' && turnNo >= 2)
        if (mode !== 'confirm-on-followup' || turnNo >= 2) {
          const fixedReply = await askClient('mcpServer/elicitation/request', {
            serverName: 'teams_fixed_context',
            mode: 'form',
            _meta: { codex_approval_kind: 'mcp_tool_call', tool_name: 'read_fixed_context' },
          })
          decisions.push({ kind: 'fixed-mcp', reply: fixedReply })
          fs.writeFileSync(path.join(home, 'prep-decisions.json'), JSON.stringify(decisions))

          if (fixedReply.result?.action === 'accept') {
            const url = extractReaderUrl()
            const token = process.env.ICODE_TEAMS_FIXED_CONTEXT_TOKEN
            const bound = await postJson(url, token, { jsonrpc: '2.0', id: 'b' + turnNo, method: 'tools/call', params: { name: 'read_fixed_context', arguments: { operation: 'bind' } } })
            if (shouldConfirmNow) {
              const payload = JSON.parse(bound.result.content[0].text)
              const ack = payload.pages[0].acknowledge
              await postJson(url, token, { jsonrpc: '2.0', id: 'c' + turnNo, method: 'tools/call', params: { name: 'read_fixed_context', arguments: { operation: 'confirm', acknowledgements: { 'business-context': ack } } } })
            }
          }
        }
        writeRollout()
        process.stdout.write(JSON.stringify({ method: 'turn/completed', params: { threadId: sessionId, turn: { id: turnId, status: 'completed' } } }) + '\\n')
      })()
    }
  }
})
`

caseTest('Codex native preparation isolates user MCP servers, enforces approval boundaries, verifies confirmation, and supports terminal handoff & manual-required', {
  category: 'unit',
  reason: 'Regression coverage for uc-agt-03: Codex CLI nativePreparation=true lifecycle via work.bootstrap.{create,send,open}, MCP/approval isolation, unconfirmed-read rejection, and headless manual-required handoff.',
  timeout: 30_000,
}, async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'teams-codex-native-prep-')))
  let reader: Awaited<ReturnType<typeof preparationReader>> | undefined
  try {
    const codexHome = join(root, 'codex-home')
    const cwd = join(root, 'workspace')
    const dataDir = join(root, 'agent-mgmt-data')
    await mkdir(codexHome, { recursive: true, mode: 0o700 })
    await mkdir(cwd, { recursive: true, mode: 0o700 })
    await mkdir(dataDir, { recursive: true, mode: 0o700 })

    await writeFile(join(codexHome, 'config.toml'), [
      'model = "deepseek-flash"',
      'model_provider = "deepseek"',
      '',
      '[mcp_servers.user_fs]',
      'url = "http://127.0.0.1:19999/mcp"',
      '',
      '[mcp_servers."dotted.server"]',
      'url = "http://127.0.0.1:19998/mcp"',
    ].join('\n') + '\n', { mode: 0o600 })

    const fakeBin = join(root, 'fake-codex-prep')
    await writeFile(fakeBin, fakeRestrictedPreparationCodex, { mode: 0o755 })
    await chmod(fakeBin, 0o755)

    const installation: CodexInstallation = {
      id: randomUUID(),
      kind: 'cli',
      entry: fakeBin,
      target: fakeBin,
      version: '0.177.4',
      configRoot: codexHome,
      checkedAt: new Date().toISOString(),
      status: 'ready',
    }

    const workCaps = await codexWorkLaunch(dataDir, installation, { action: 'work.capabilities' }) as Record<string, unknown>
    const ctxCaps = await codexWorkLaunch(dataDir, installation, { action: 'context.capabilities' }) as Record<string, unknown>
    assert.equal(workCaps.status, 'supported')
    assert.equal(workCaps.nativePreparation, true)
    assert.equal(ctxCaps.contextPackage, true)
    assert.equal(ctxCaps.nativePreparation, true)

    const token = 'a'.repeat(64)
    const args = await buildCodexRestrictedAppServerArgs(codexHome, { url: 'http://127.0.0.1:45123/context', token })
    assert.ok(args.includes('mcp_servers.user_fs.enabled=false'))
    assert.ok(args.includes('mcp_servers."dotted.server".enabled=false'))
    assert.ok(args.some(arg => arg.includes('mcp_servers.teams_fixed_context=') && arg.includes('bearer_token_env_var="ICODE_TEAMS_FIXED_CONTEXT_TOKEN"')))
    assert.equal(args.some(arg => arg.includes(token)), false, 'reader bearer token must stay out of argv')

    const defaults = await readCodexConfigDefaults(codexHome)
    const hash = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex')
    let confirmed = false
    const ackToken = 'ack-codex-01'
    reader = await preparationReader(async op => {
      if (op.operation === 'bind') {
        return {
          mode: 'inline',
          materials: [{ id: 'business-context', required: true, bytes: 32, mediaType: 'application/json' }],
          pages: [{ materialId: 'business-context', content: '{"goal":"test"}', acknowledge: ackToken }],
        }
      }
      if (op.operation === 'confirm') {
        assert.equal(op.acknowledgements?.['business-context'], ackToken)
        confirmed = true
        return { context: 'loaded' }
      }
      throw new Error(`Unexpected op: ${op.operation}`)
    }, { status: () => ({ requiresConfirmation: true, confirmed, bound: true }) })

    const terminalCalls: Array<{ cmd: unknown; opts: unknown }> = []
    let manualMode = false
    const preparations = new CodexPreparations(dataDir, {
      startTerminal: async (cmd, opts) => {
        terminalCalls.push({ cmd, opts })
        return manualMode
          ? { message: '请手动在终端运行命令', instructions: 'codex resume ...' }
          : { message: '已在终端打开 Codex 会话' }
      },
    })

    const makePrep = (tag: string) => ({
      key: hash(['codex-prep-key', tag]),
      digest: hash(['codex-prep-digest', tag]),
      cwd,
      role: 'default',
      model: 'deepseek-flash',
      proof: {
        roleFingerprint: hash(['codex-role', 'default']),
        modelFingerprint: hash(['codex-model', defaults.configRevision, 'deepseek-flash']),
      },
    })

    const prep1 = makePrep('confirmed')
    const created = await codexWorkLaunch(dataDir, installation, {
      action: 'work.bootstrap.create',
      preparation: prep1,
      reader: reader.endpoint,
    }, undefined, undefined, preparations) as { stage: string; sessionId: string }
    assert.equal(created.stage, 'created')
    assert.ok(created.sessionId)

    const verifiedBeforeSend = await codexWorkLaunch(dataDir, installation, {
      action: 'context.verify-preparation-session',
      native: { sessionId: created.sessionId, cwd },
    }, undefined, undefined, preparations) as { verified: boolean }
    assert.equal(verifiedBeforeSend.verified, true)

    const sent = await codexWorkLaunch(dataDir, installation, {
      action: 'work.bootstrap.send',
      preparation: prep1,
      prompt: '请准备处理当前任务。',
    }, undefined, undefined, preparations) as { stage: string; sessionId: string }
    assert.equal(sent.stage, 'prepared')
    assert.equal(confirmed, true)

    const threadStartParams = JSON.parse(await readFile(join(codexHome, 'prep-thread-start.json'), 'utf8'))
    assert.equal(threadStartParams.approvalPolicy, 'untrusted')
    assert.equal(threadStartParams.sandbox, 'read-only')
    const decisions = JSON.parse(await readFile(join(codexHome, 'prep-decisions.json'), 'utf8')) as Array<{ kind: string; reply: { result?: Record<string, unknown> } }>
    assert.equal(decisions.find(d => d.kind === 'cmd')?.reply.result?.decision, 'decline')
    assert.equal(decisions.find(d => d.kind === 'file')?.reply.result?.decision, 'decline')
    assert.equal(decisions.find(d => d.kind === 'foreign-mcp')?.reply.result?.action, 'decline')
    assert.equal(decisions.find(d => d.kind === 'fixed-mcp')?.reply.result?.action, 'accept')

    const validInvocation = {
      ICODE_TEAMS_CLI: join(root, 'icode-teams'),
      ICODE_TEAMS_CONTEXT_PACKAGE: JSON.stringify({ requestId: 'req-prep-1', componentId: 'team-collaboration' }),
    }
    manualMode = true
    const manualOpen = await codexWorkLaunch(dataDir, installation, {
      action: 'work.bootstrap.open',
      preparation: prep1,
      invocation: validInvocation,
    }, undefined, undefined, preparations) as { stage: string; handoff: { kind: string; instructions?: string } }
    assert.equal(manualOpen.stage, 'prepared')
    assert.equal(manualOpen.handoff.kind, 'manual-required')

    manualMode = false
    const opened = await codexWorkLaunch(dataDir, installation, {
      action: 'work.bootstrap.open',
      preparation: prep1,
      invocation: validInvocation,
    }, undefined, undefined, preparations) as { stage: string; handoff: { kind: string } }
    assert.equal(opened.stage, 'opened')
    assert.equal(opened.handoff.kind, 'terminal-requested')
    const lastLaunch = terminalCalls.at(-1)!
    assert.deepEqual((lastLaunch.cmd as { args: string[] }).args, ['resume', created.sessionId, '-C', cwd, '-m', 'deepseek-flash'])
    assert.equal((lastLaunch.opts as { receiptPath?: string }).receiptPath, await codexTerminalReceiptPath(dataDir, codexHome, created.sessionId))

    const verifiedAfterOpen = await codexWorkLaunch(dataDir, installation, {
      action: 'context.verify-session',
      native: { sessionId: created.sessionId, cwd },
    }, undefined, undefined, preparations) as { verified: boolean }
    assert.equal(verifiedAfterOpen.verified, true)

    confirmed = false
    await writeFile(join(codexHome, 'prep-mode'), 'skip-confirm')
    const prep2 = makePrep('unconfirmed')
    await codexWorkLaunch(dataDir, installation, {
      action: 'work.bootstrap.create',
      preparation: prep2,
      reader: reader.endpoint,
    }, undefined, undefined, preparations)
    const unconfirmed = await codexWorkLaunch(dataDir, installation, {
      action: 'work.bootstrap.send',
      preparation: prep2,
      prompt: '请准备处理当前任务。',
    }, undefined, undefined, preparations) as { stage: string; diagnostic?: string }
    assert.equal(unconfirmed.stage, 'attention')
    assert.match(unconfirmed.diagnostic ?? '', /read_fixed_context/)
    await assert.rejects(
      codexWorkLaunch(dataDir, installation, {
        action: 'work.bootstrap.open',
        preparation: prep2,
        invocation: validInvocation,
      }, undefined, undefined, preparations),
      /尚未处于可打开阶段/,
    )

    confirmed = false
    await writeFile(join(codexHome, 'prep-mode'), 'confirm-on-followup')
    const prep3 = { ...makePrep('resume-followup'), sessionId: created.sessionId }
    const resumedCreated = await codexWorkLaunch(dataDir, installation, {
      action: 'work.bootstrap.create',
      preparation: prep3,
      reader: reader.endpoint,
    }, undefined, undefined, preparations) as { stage: string; sessionId: string }
    assert.equal(resumedCreated.stage, 'created')
    assert.equal(resumedCreated.sessionId, created.sessionId)
    const resumedSent = await codexWorkLaunch(dataDir, installation, {
      action: 'work.bootstrap.send',
      preparation: prep3,
      prompt: '请准备处理当前任务。',
    }, undefined, undefined, preparations) as { stage: string; sessionId: string }
    assert.equal(resumedSent.stage, 'prepared')
    assert.equal(confirmed, true)
    const threadResumeParams = JSON.parse(await readFile(join(codexHome, 'prep-thread-resume.json'), 'utf8'))
    assert.match(threadResumeParams.developerInstructions, /冷恢复刷新轮特别说明/)
    const resumeTurns = JSON.parse(await readFile(join(codexHome, 'prep-turns.json'), 'utf8')) as string[]
    assert.equal(resumeTurns.length, 2)
    assert.match(resumeTurns[1] ?? '', /read_fixed_context/)
    await preparations.dispose()
  } finally {
    await reader?.close()
    await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  }
})

caseTest('Codex terminal receipt deduplicates live sessions with already-open and resumes cleanly once exited', {
  category: 'unit',
  reason: 'Regression coverage for uc-agt-03 stage 3: live terminal receipt reports state=open and returns already-open without spawning a duplicate terminal; exited receipt restores state=restorable.',
  timeout: 15_000,
}, async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'teams-codex-dedup-')))
  try {
    const codexHome = join(root, 'codex-home')
    const cwd = join(root, 'workspace')
    const dataDir = join(root, 'agent-mgmt-data')
    await mkdir(join(codexHome, 'sessions', '2026', '12', '15'), { recursive: true, mode: 0o700 })
    await mkdir(cwd, { recursive: true, mode: 0o700 })
    await mkdir(join(dataDir, 'session-terminals'), { recursive: true, mode: 0o700 })
    await writeFile(join(codexHome, 'config.toml'), 'model = "deepseek-flash"\nmodel_provider = "deepseek"\n', { mode: 0o600 })

    const codexBin = join(root, 'fake-codex')
    await writeFile(codexBin, fakeCodexAppServer, { mode: 0o755 })
    await chmod(codexBin, 0o755)

    const sessionId = randomUUID()
    const rolloutPath = join(codexHome, 'sessions', '2026', '12', '15', `rollout-2026-12-15T10-00-00-${sessionId}.jsonl`)
    await writeFile(rolloutPath, buildSampleRollout(sessionId, cwd, 'deepseek-flash'), { mode: 0o600 })

    const installation: CodexInstallation = {
      id: randomUUID(),
      kind: 'cli',
      entry: codexBin,
      target: codexBin,
      version: '0.177.4',
      configRoot: codexHome,
      checkedAt: new Date().toISOString(),
      status: 'ready',
    }

    const receiptPath = await codexTerminalReceiptPath(dataDir, codexHome, sessionId)

    assert.equal(await isCodexTerminalOpen(dataDir, codexHome, sessionId), false)
    const previewBefore = await previewCodexWork(installation, { sessionId, cwd }, dataDir)
    assert.equal(previewBefore.available, true)
    assert.equal(previewBefore.state, 'restorable')

    await writeFile(receiptPath, JSON.stringify({ pid: process.pid, state: 'started' }), { mode: 0o600 })
    assert.equal(await isCodexTerminalOpen(dataDir, codexHome, sessionId), true)
    const previewOpen = await previewCodexWork(installation, { sessionId, cwd }, dataDir)
    assert.equal(previewOpen.available, true)
    assert.equal(previewOpen.state, 'open')

    const cfgReturn = await codexSavedSessionConfiguration(installation, { sessionId, cwd }, { dataDir, returnToTerminal: true }) as { status?: string; focus?: string }
    assert.equal(cfgReturn.status, 'already-open')
    assert.equal(cfgReturn.focus, 'manual')

    const resumeNative = {
      sessionId,
      cwd,
      instanceId: installation.id,
      adapterId: 'codex',
      environment: 'local',
    }
    let terminalSpawnCount = 0
    const mockStartTerminal = async () => {
      terminalSpawnCount += 1
      return { message: '已在终端恢复原 Codex 会话。' }
    }
    const resumedWhileOpen = await codexWorkLaunch(dataDir, installation, {
      action: 'work.session.resume',
      native: resumeNative,
    }, undefined, undefined, undefined, mockStartTerminal) as { status: string; focus?: string; message?: string }
    assert.equal(resumedWhileOpen.status, 'already-open')
    assert.equal(resumedWhileOpen.focus, 'manual')
    assert.match(resumedWhileOpen.message ?? '', /仍在运行/)
    assert.equal(terminalSpawnCount, 0, 'must not spawn a second terminal while original terminal is alive')

    await writeFile(receiptPath, JSON.stringify({ pid: process.pid, state: 'exited', exitCode: 0 }), { mode: 0o600 })
    assert.equal(await isCodexTerminalOpen(dataDir, codexHome, sessionId), false)
    const previewClosed = await previewCodexWork(installation, { sessionId, cwd }, dataDir)
    assert.equal(previewClosed.available, true)
    assert.equal(previewClosed.state, 'restorable')

    const resumedAfterExit = await codexWorkLaunch(dataDir, installation, {
      action: 'work.session.resume',
      native: resumeNative,
    }, undefined, undefined, undefined, mockStartTerminal) as { status: string }
    assert.equal(resumedAfterExit.status, 'resumed')
    assert.equal(terminalSpawnCount, 1)
  } finally {
    await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  }
})

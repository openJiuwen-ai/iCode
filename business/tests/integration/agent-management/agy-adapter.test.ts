// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { Context } from '@deepseek-ai/cordis'
import { createHash } from 'node:crypto'
import { chmod, mkdir, mkdtemp, realpath, rm, symlink, truncate, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { isAbsolute, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { pathToFileURL } from 'node:url'
import { caseTest, checkpoint as assert } from '../../../../engineering/testing/flow-test.js'
import { importFixtureModule } from '../../../../engineering/testing/fixture-module.js'
import { observedTestContext } from '../../../../engineering/testing/observed-operation-flow.js'
import type { CallClientPlugin } from '../../../../framework/shared/plugin-contracts/calls.js'
import { packAgentAdapterAgy } from '../../../domain/agent-adapter-agy/pack.js'
import { AGY_READ_ONLY_REASON } from '../../../domain/agent-adapter-agy/src/client/configuration-contract.js'
import { AGY_NATIVE_IMPORT_UNSUPPORTED_REASON } from '../../../domain/agent-adapter-agy/src/contract.js'
import { resolveAgyLaunch } from '../../../domain/agent-adapter-agy/src/client/launch.js'
import { AgyNativeSessions } from '../../../domain/agent-adapter-agy/src/client/native-sessions.js'
import {
  resolveAgyAcpArgs,
  resolveAgyConfigArgs,
  resolveAgyConfigEnv,
  resolveAgyConfigRoot,
} from '../../../domain/agent-adapter-agy/src/client/runtime.js'
import { AGY_MAX_DOMAIN_TURN_CONTENT_CHARS } from '../../../domain/agent-adapter-agy/src/client/session-snapshot.js'
import { SESSION_SNAPSHOT_MAX_BYTES } from '@icode-teams/plugin-sdk/foundation/agent-runtime/session-snapshot'
import { agyNativeHooks } from '../../../foundation/hook-management/src/client/native/agy.js'
import { checkedAdapterDescription } from '@icode-teams/plugin-sdk/foundation/agent-runtime/adapter'
import { isVerifiedAgyVersion, verifiedAgyMinVersion } from '../../../domain/agent-adapter-agy/src/shared/verified-version.js'
import { AgentEnvironment } from '@icode-teams/plugin-sdk/node/local-terminal'
import { agentEnvironmentKeys } from '@icode-teams/plugin-sdk/node/process-environment'

const sha256 = (bytes: Buffer | string) => createHash('sha256').update(bytes).digest('hex')

async function writeFakeAgyNpmShim(dir: string, scriptBody: string): Promise<string> {
  const pkgDir = join(dir, 'node_modules', '@antigravity', 'cli')
  const binDir = join(pkgDir, 'bin')
  await mkdir(binDir, { recursive: true })
  await writeFile(join(pkgDir, 'package.json'), JSON.stringify({
    name: '@antigravity/cli',
    type: 'module',
    bin: { agy: './bin/agy.mjs' },
  }, null, 2), 'utf8')
  const scriptPath = join(binDir, 'agy.mjs')
  await writeFile(scriptPath, `#!/usr/bin/env node\n${scriptBody}`, 'utf8')
  const cmdPath = join(dir, 'agy.cmd')
  const shimSource = [
    '@ECHO off',
    'GOTO start',
    ':find_dp0',
    'SET dp0=%~dp0',
    'EXIT /b',
    ':start',
    'SETLOCAL',
    'CALL :find_dp0',
    'IF EXIST "%dp0%\\node.exe" (',
    '  SET "_prog=%dp0%\\node.exe"',
    ') ELSE (',
    '  SET "_prog=node"',
    '  SET PATHEXT=%PATHEXT:;.JS;=;%',
    ')',
    'endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%"  "%dp0%\\node_modules\\@antigravity\\cli\\bin\\agy.mjs" %*',
    '',
  ].join('\r\n')
  await writeFile(cmdPath, shimSource, 'utf8')
  return cmdPath
}

async function makeFakeAgyCli(
  dir: string,
  options: {
    version?: string
    stateFile: string
    logFile?: string
  },
): Promise<string> {
  const scriptBody = `
import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs'
import { isAbsolute } from 'node:path'
import { createInterface } from 'node:readline'

const args = process.argv.slice(2)
const version = ${JSON.stringify(options.version ?? '1.5.27')}
const stateFile = ${JSON.stringify(options.stateFile)}
const logFile = ${JSON.stringify(options.logFile ?? '')}

if (logFile) appendFileSync(logFile, JSON.stringify({ argv: args }) + '\\n')

if (process.env.AGY_APP_DATA_DIR && isAbsolute(process.env.AGY_APP_DATA_DIR)) {
  process.stderr.write('AGY_APP_DATA_DIR must not be absolute: ' + process.env.AGY_APP_DATA_DIR + '\\n')
  process.exit(2)
}

if (args.includes('--version') || args.includes('-v')) {
  process.stdout.write(version + '\\n')
  process.exit(0)
}

const appDataIdx = args.indexOf('--app-data-dir')
if (appDataIdx >= 0) {
  const val = args[appDataIdx + 1] ?? ''
  if (isAbsolute(val)) {
    process.stderr.write('--app-data-dir must not be absolute: ' + val + '\\n')
    process.exit(2)
  }
}

if (args[0] !== 'acp' || !args.includes('--stdio')) {
  process.stderr.write('unexpected args: ' + args.join(' ') + '\\n')
  process.exit(1)
}

function loadState() {
  if (!existsSync(stateFile)) return { seq: 0, sessions: {} }
  return JSON.parse(readFileSync(stateFile, 'utf8'))
}
function saveState(state) {
  writeFileSync(stateFile, JSON.stringify(state, null, 2))
}
function send(msg) {
  process.stdout.write(JSON.stringify(msg) + '\\n')
}

const pendingPermissions = new Map()
let nextRpcId = 1

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity })
rl.on('line', line => {
  const trimmed = line.trim()
  if (!trimmed) return
  const msg = JSON.parse(trimmed)
  if (msg.id !== undefined && !msg.method) {
    const resolver = pendingPermissions.get(msg.id)
    if (resolver) {
      pendingPermissions.delete(msg.id)
      resolver(msg.result)
    }
    return
  }
  const { id, method, params = {} } = msg
  if (method === 'initialize') {
    send({
      jsonrpc: '2.0',
      id,
      result: {
        protocolVersion: 1,
        agentInfo: { name: 'Antigravity ACP Server', version },
        agentCapabilities: {
          loadSession: true,
          sessionCapabilities: {
            resume: {},
            close: {},
            load: {},
            list: {},
            additionalDirectories: {},
            fork: {},
          },
        },
      },
    })
    return
  }
  if (method === 'session/list') {
    const state = loadState()
    const all = Object.values(state.sessions)
      .filter(item => !params.cwd || item.cwd === params.cwd)
    send({ jsonrpc: '2.0', id, result: { sessions: all } })
    return
  }
  if (method === 'session/new') {
    const state = loadState()
    state.seq += 1
    const suffix = String(state.seq).padStart(12, '0')
    const sessionId = '11111111-2222-4333-8444-' + suffix
    state.sessions[sessionId] = {
      sessionId,
      cwd: params.cwd,
      title: 'Session ' + state.seq,
      updatedAt: new Date().toISOString(),
      history: [],
    }
    saveState(state)
    send({
      jsonrpc: '2.0',
      id,
      result: {
        sessionId,
        models: {
          availableModels: [
            { modelId: 'gemini-4-neon-high', name: 'Gemini 4 Neon High' },
          ],
        },
      },
    })
    return
  }
  if (method === 'session/load') {
    const state = loadState()
    const session = state.sessions[params.sessionId]
    if (!session) {
      send({ jsonrpc: '2.0', id, error: { code: -32000, message: 'session not found' } })
      return
    }
    for (const item of session.history) {
      send({
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId: session.sessionId,
          update: {
            sessionUpdate: item.role === 'user' ? 'user_message_chunk' : 'agent_message_chunk',
            content: { type: 'text', text: item.text },
          },
        },
      })
    }
    send({ jsonrpc: '2.0', id, result: { sessionId: session.sessionId } })
    return
  }
  if (method === 'session/prompt') {
    const text = params.prompt?.[0]?.text ?? ''
    const state = loadState()
    const session = state.sessions[params.sessionId]
    if (!session) {
      send({ jsonrpc: '2.0', id, error: { code: -32000, message: 'session not found' } })
      return
    }
    if (text.includes('NEED_APPROVAL')) {
      const reqId = nextRpcId++
      pendingPermissions.set(reqId, result => {
        const reply = 'approved:' + (result?.outcome?.optionId ?? result?.outcome?.outcome ?? 'none')
        session.history.push({ role: 'user', text }, { role: 'assistant', text: reply })
        saveState(state)
        send({
          jsonrpc: '2.0',
          method: 'session/update',
          params: {
            sessionId: params.sessionId,
            update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: reply } },
          },
        })
        send({ jsonrpc: '2.0', id, result: { stopReason: 'end_turn' } })
      })
      send({
        jsonrpc: '2.0',
        id: reqId,
        method: 'session/request_permission',
        params: {
          sessionId: params.sessionId,
          toolCall: { toolCallId: 'tc-1', title: 'Run check', kind: 'shell', rawInput: { cmd: 'echo ok' } },
          options: [
            { optionId: 'allow_once', name: 'Allow once', kind: 'allow_once' },
            { optionId: 'reject', name: 'Reject', kind: 'reject_once' },
          ],
        },
      })
      return
    }
    if (text.includes('HANG_FOR_CANCEL')) {
      return
    }
    const reply = 'echo:' + text
    session.history.push({ role: 'user', text }, { role: 'assistant', text: reply })
    saveState(state)
    send({
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId: params.sessionId,
        update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: reply } },
      },
    })
    send({ jsonrpc: '2.0', id, result: { stopReason: 'end_turn' } })
    return
  }
  if (method === 'session/cancel') {
    return
  }
  if (method === 'session/close') {
    send({ jsonrpc: '2.0', id, result: {} })
    return
  }
  if (method === 'session/set_model' || method === 'session/set_config_option') {
    send({ jsonrpc: '2.0', id, result: {} })
    return
  }
  send({ jsonrpc: '2.0', id, error: { code: -32601, message: 'method not found: ' + method } })
})
`
  const mjsPath = join(dir, 'fake-agy.mjs')
  await writeFile(mjsPath, scriptBody, 'utf8')
  if (process.platform === 'win32') {
    return await writeFakeAgyNpmShim(dir, scriptBody)
  }
  const binPath = join(dir, 'agy')
  await writeFile(binPath, `#!/bin/sh\nexec "${process.execPath}" "${mjsPath}" "$@"\n`, 'utf8')
  await chmod(binPath, 0o755)
  return binPath
}

async function loadPackedAgyFactory(root: string, tag = '1.0.0') {
  const artifact = await packAgentAdapterAgy(tag, join(root, `artifact-${tag}.json`))
  const modulePath = join(root, `adapter-${tag}.mjs`)
  await writeFile(modulePath, artifact.files['business.js']!, 'utf8')
  const factory = (await importFixtureModule(pathToFileURL(modulePath).href)).default as (
    ctx: Context,
    cfg?: any,
    env?: AgentEnvironment,
    startTerminal?: any,
  ) => void
  return { artifact, factory }
}

function createAgySummariesDb(
  dbPath: string,
  rows: Array<{
    conversation_id: string
    title: string
    preview?: string
    step_count: number
    last_modified_time: string
    workspace_uris: string
  }>,
): void {
  const db = new DatabaseSync(dbPath)
  try {
    db.exec(`
      CREATE TABLE conversation_summaries (
        conversation_id text PRIMARY KEY,
        title text NOT NULL DEFAULT "",
        preview text NOT NULL DEFAULT "",
        step_count integer NOT NULL DEFAULT 0,
        last_modified_time datetime NOT NULL,
        workspace_uris text NOT NULL
      )
    `)
    const insert = db.prepare(`
      INSERT INTO conversation_summaries (conversation_id, title, preview, step_count, last_modified_time, workspace_uris)
      VALUES (?, ?, ?, ?, ?, ?)
    `)
    for (const row of rows) {
      insert.run(row.conversation_id, row.title, row.preview ?? row.title, row.step_count, row.last_modified_time, row.workspace_uris)
    }
  } finally {
    db.close()
  }
}

async function writeTranscript(configRoot: string, sessionId: string, lines: Record<string, unknown>[]): Promise<string> {
  const logsDir = join(configRoot, 'brain', sessionId, '.system_generated', 'logs')
  await mkdir(logsDir, { recursive: true })
  const filePath = join(logsDir, 'transcript_full.jsonl')
  await writeFile(filePath, lines.map(item => JSON.stringify(item)).join('\n') + '\n', 'utf8')
  return filePath
}

caseTest('packAgentAdapterAgy, adapter.describe, config root resolution, and ACP relative --app-data-dir guard', {
  category: 'unit',
  reason: 'Verifies packed agent-adapter-agy manifest, adapter.describe contract, verified version baseline, Windows env keys, config root overrides, and relative --app-data-dir ACP args.',
}, async () => {
  assert.equal(verifiedAgyMinVersion, '1.5.16')
  assert.equal(isVerifiedAgyVersion('1.5.16'), true)
  assert.equal(isVerifiedAgyVersion('1.5.27'), true)
  assert.equal(isVerifiedAgyVersion('1.5.15'), false)
  assert.equal(agentEnvironmentKeys.includes('ICODE_AGY_COMMAND'), true)

  const root = await mkdtemp(join(tmpdir(), 'agy-adapter-pack-'))
  try {
    const artifactPath = join(root, 'artifact.json')
    const artifact = await packAgentAdapterAgy('1.0.0', artifactPath)
    assert.equal(artifact.manifest.id, 'agent-adapter-agy')
    assert.equal(artifact.manifest.hostApi, '5')
    assert.equal(artifact.manifest.uiApi, '7')
    assert.ok(artifact.manifest.peerActions?.includes('session.capture.list'))
    assert.ok(artifact.manifest.peerActions?.includes('session.export.open'))
    assert.ok(artifact.manifest.peerActions?.includes('session.snapshot.extract'))
    assert.ok(artifact.manifest.peerActions?.includes('session.import.capabilities'))

    const fakeHome = join(root, 'home')
    const customConfigRoot = join(root, 'custom-gemini', 'custom-agy')
    const stateFile = join(root, 'acp-state.json')
    const fakeBin = await makeFakeAgyCli(root, { stateFile, version: '1.5.27' })

    assert.equal(resolveAgyConfigRoot({ HOME: fakeHome, USERPROFILE: fakeHome }), join(fakeHome, '.gemini', 'antigravity-cli'))
    assert.equal(resolveAgyConfigRoot({ HOME: fakeHome, USERPROFILE: fakeHome, GEMINI_DIR: join(root, 'gdir') }), join(root, 'gdir', 'antigravity-cli'))
    assert.equal(resolveAgyConfigRoot({ HOME: fakeHome, USERPROFILE: fakeHome, ICODE_AGY_CONFIG_ROOT: customConfigRoot }), customConfigRoot)

    const defaultArgs = resolveAgyAcpArgs(join(fakeHome, '.gemini', 'antigravity-cli'), { HOME: fakeHome, USERPROFILE: fakeHome })
    assert.deepEqual(defaultArgs, ['acp', '--stdio', '--disable-telemetry'])
    const customArgs = resolveAgyAcpArgs(customConfigRoot, { HOME: fakeHome, USERPROFILE: fakeHome })
    const appDataIdx = customArgs.indexOf('--app-data-dir')
    assert.ok(appDataIdx >= 0)
    assert.equal(isAbsolute(customArgs[appDataIdx + 1]!), false)
    assert.equal(customArgs[appDataIdx + 1], 'custom-agy')
    assert.equal(customArgs[customArgs.indexOf('--gemini-dir') + 1], join(root, 'custom-gemini'))

    const modulePath = join(root, 'adapter.mjs')
    await writeFile(modulePath, artifact.files['business.js']!, 'utf8')
    const factory = (await importFixtureModule(pathToFileURL(modulePath).href)).default as (ctx: Context, cfg?: any, env?: AgentEnvironment) => void
    const env = new AgentEnvironment({
      inherited: () => ({ ...process.env, HOME: fakeHome, USERPROFILE: fakeHome, ICODE_AGY_COMMAND: fakeBin, ICODE_AGY_CONFIG_ROOT: customConfigRoot }),
    })
    const { context: ctx } = observedTestContext('agy-adapter-pack-test')
    try {
      const install = (context: Context) => factory(context, { dataDir: join(root, 'data') }, env)
      install.inject = ['observe']
      await ctx.plugin(install)
      const service = ctx.get('agent-adapter-agy') as { call(input: unknown, callPlugin?: CallClientPlugin, caller?: { componentId: string }): Promise<any> }
      const desc = checkedAdapterDescription(await service.call({ action: 'adapter.describe' }), 'agent-adapter-agy')
      assert.equal(desc.id, 'agy')
      assert.equal(desc.toolType, 'agy')
      assert.equal(desc.name, 'Antigravity CLI')
      assert.equal(desc.supportStatus, 'supported')
      assert.equal(desc.nativeSessions, true)
      assert.equal(desc.workSessions, true)
      assert.deepEqual(desc.snapshotFormats, ['agy-transcript-jsonl'])
      assert.deepEqual(desc.sessionCapabilities, {
        capture: true,
        export: true,
        import: false,
        sessionIdFormat: 'uuid',
        canonicalToolId: 'agy',
        sessionEnvVars: ['ANTIGRAVITY_CONVERSATION_ID', 'AGY_CONVERSATION_ID'],
      })

      const probed = await service.call({ action: 'adapter.probe' })
      assert.equal(probed.provider.detected, true)
      assert.equal(probed.provider.health, 'healthy')
      assert.equal(probed.provider.version, '1.5.27')
      assert.equal(probed.configRoot, customConfigRoot)

      const discovery = await service.call({ action: 'adapter.skill-discovery' })
      assert.equal(discovery.detected, true)
    } finally {
      await ctx.fiber.dispose()
    }
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('AGY ACP native sessions handshake, list/new/load/prompt/approval/cancel', {
  category: 'unit',
  reason: 'Verifies AgyNativeSessions spawns agy acp --stdio --disable-telemetry with relative --app-data-dir and handles ACP v1 session lifecycle end to end.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'agy-adapter-acp-'))
  try {
    const workspace = join(root, 'workspace')
    const configRoot = join(root, 'gemini-dir', 'agy-data')
    await mkdir(workspace, { recursive: true })
    await mkdir(configRoot, { recursive: true })
    const stateFile = join(root, 'acp-state.json')
    const logFile = join(root, 'acp-argv.log')
    const fakeBin = await makeFakeAgyCli(root, { stateFile, logFile })

    const testEnv = { ...process.env, HOME: root, USERPROFILE: root }
    const launch = await resolveAgyLaunch(fakeBin, await realpath(fakeBin), testEnv)
    const native = new AgyNativeSessions(launch.command, '1.5.27', configRoot, launch.args, testEnv)
    try {
      const caps = await native.call({ action: 'native.capabilities' })
      assert.equal(caps.capabilities.operations.create, true)
      assert.equal(caps.capabilities.operations.resume, true)

      const created = await native.call({ action: 'native.create', cwd: workspace })
      assert.equal(created.connection, 'connected')
      const sessionId = created.session.id as string
      assert.ok(sessionId.startsWith('11111111-2222-4333-8444-'))

      const listed = await native.call({ action: 'native.list', cwd: workspace })
      assert.ok(listed.sessions.some((s: any) => s.id === sessionId))

      await native.call({ action: 'native.send', sessionId, message: 'NEED_APPROVAL check' })
      let snapshot: any
      for (let i = 0; i < 50; i++) {
        snapshot = await native.call({ action: 'native.read', sessionId })
        if (snapshot.requests.length > 0) break
        await new Promise(r => setTimeout(r, 20))
      }
      assert.equal(snapshot.requests.length, 1)
      await native.call({ action: 'native.respond', sessionId, requestId: snapshot.requests[0].id, response: { decision: 'allow_once' } })
      for (let i = 0; i < 50; i++) {
        snapshot = await native.call({ action: 'native.read', sessionId })
        if (snapshot.session.status === 'idle') break
        await new Promise(r => setTimeout(r, 20))
      }
      assert.equal(snapshot.session.status, 'idle')
      assert.ok(snapshot.items.some((item: any) => item.kind === 'assistant' && item.text.includes('approved:allow_once')))

      await native.call({ action: 'native.send', sessionId, message: 'HANG_FOR_CANCEL' })
      const cancelReply = await native.call({ action: 'native.cancel', sessionId })
      assert.equal(cancelReply.accepted, true)

      await assert.rejects(() => native.call({ action: 'native.delete', sessionId }), /conversations clean/)
    } finally {
      await native.dispose()
    }

    const native2 = new AgyNativeSessions(launch.command, '1.5.27', configRoot, launch.args, testEnv)
    try {
      const listed = await native2.call({ action: 'native.list', cwd: workspace })
      assert.equal(listed.sessions.length, 1)
      const resumed = await native2.call({ action: 'native.resume', sessionId: listed.sessions[0].id, cwd: workspace })
      assert.equal(resumed.connection, 'connected')
      assert.ok(resumed.items.some((item: any) => item.kind === 'assistant' && item.text.includes('approved:allow_once')))
    } finally {
      await native2.dispose()
    }
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('AGY read-only configuration preview, secret redaction, write rejection, and read-only hooks', {
  category: 'unit',
  reason: 'Verifies AGY configuration preview reads settings.json, hooks.json, mcp_config.json, and ~/.agents/skills with redaction and explicitly rejects all write operations.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'agy-adapter-config-'))
  try {
    const fakeHome = join(root, 'home')
    const configRoot = join(fakeHome, '.gemini', 'antigravity-cli')
    const sharedSkillDir = join(fakeHome, '.agents', 'skills', 'demo-skill')
    const userSkillDir = join(configRoot, 'skills', 'agy-only-skill')
    await mkdir(sharedSkillDir, { recursive: true })
    await mkdir(userSkillDir, { recursive: true })

    await writeFile(join(configRoot, 'settings.json'), JSON.stringify({
      model: 'gemini-4-neon-high',
      apiKey: 'SUPER_SECRET_KEY_123',
      allowNonWorkspaceAccess: true,
    }, null, 2), 'utf8')
    await writeFile(join(configRoot, 'hooks.json'), JSON.stringify({
      BeforeTool: [{ matcher: 'Bash', command: 'echo audit' }],
    }, null, 2), 'utf8')
    await writeFile(join(configRoot, 'mcp_config.json'), JSON.stringify({
      mcpServers: {
        browser: { command: 'npx', args: ['-y', '@demo/browser'], env: { API_TOKEN: 'TOK_SECRET_999' } },
      },
    }, null, 2), 'utf8')
    await writeFile(join(sharedSkillDir, 'SKILL.md'), '---\nname: demo-skill\ndescription: Shared skill\n---\n# Demo\n', 'utf8')
    await writeFile(join(userSkillDir, 'SKILL.md'), '---\nname: agy-only-skill\ndescription: AGY user skill\n---\n# AGY\n', 'utf8')

    const fakeBin = await makeFakeAgyCli(root, { stateFile: join(root, 's.json') })
    const { factory: agyAdapter } = await loadPackedAgyFactory(root, '1.0.0-config')
    const env = new AgentEnvironment({
      inherited: () => ({ ...process.env, HOME: fakeHome, USERPROFILE: fakeHome, ICODE_AGY_COMMAND: fakeBin }),
    })
    const { context: ctx } = observedTestContext('agy-adapter-config-test')
    try {
      const install = (context: Context) => agyAdapter(context, { dataDir: join(root, 'data') }, env)
      install.inject = ['observe']
      await ctx.plugin(install)
      const service = ctx.get('agent-adapter-agy') as { call(input: unknown): Promise<any> }

      const listed = await service.call({ action: 'configuration.list' })
      assert.equal(listed.configuration.readOnly, true)
      assert.equal(listed.configuration.readOnlyReason, AGY_READ_ONLY_REASON)
      assert.equal(listed.configuration.resources.model.length, 1)
      assert.equal(listed.configuration.resources.model[0].name, 'gemini-4-neon-high')
      assert.equal(listed.configuration.resources.mcp.length, 1)
      assert.equal(listed.configuration.resources.mcp[0].name, 'browser')
      assert.equal(listed.configuration.hooks.length, 1)
      assert.equal(listed.configuration.resources.skill.length, 2)

      const settingsFile = listed.configuration.files.find((f: any) => f.category === 'model')
      const settingsDoc = await service.call({
        action: 'configuration.read',
        category: 'model',
        binding: listed.configuration.binding,
        key: settingsFile.key,
      })
      assert.equal(settingsDoc.document.readOnly, true)
      assert.ok(!settingsDoc.document.content.includes('SUPER_SECRET_KEY_123'))
      assert.ok(settingsDoc.document.content.includes('[REDACTED]'))

      const mcpFile = listed.configuration.files.find((f: any) => f.category === 'mcp')
      const mcpDoc = await service.call({
        action: 'configuration.read',
        category: 'mcp',
        binding: listed.configuration.binding,
        key: mcpFile.key,
      })
      assert.ok(!mcpDoc.document.content.includes('TOK_SECRET_999'))
      assert.ok(mcpDoc.document.content.includes('[REDACTED]'))

      await assert.rejects(() => service.call({ action: 'configuration.save', binding: listed.configuration.binding, key: settingsFile.key, content: '{}', expectedRevision: settingsDoc.document.revision }), /只读/)
      await assert.rejects(() => service.call({ action: 'configuration.delete', key: settingsFile.key }), /只读/)
      await assert.rejects(() => service.call({ action: 'configuration.application', operation: 'save' }), /只读/)

      const hookCaps = await agyNativeHooks({
        action: 'hooks.capabilities',
        target: { tool: 'agy', entry: fakeBin, target: fakeBin, configRoot, version: '1.5.27' },
      }) as any
      assert.equal(hookCaps.tool, 'agy')
      assert.equal(hookCaps.operations.list, true)
      assert.equal(hookCaps.operations.register, false)

      const hookList = await agyNativeHooks({
        action: 'hooks.list',
        target: { tool: 'agy', entry: fakeBin, target: fakeBin, configRoot, version: '1.5.27' },
      }) as any
      assert.equal(hookList.native.length, 1)
      assert.equal(hookList.native[0].event, 'BeforeTool')

      await assert.rejects(() => agyNativeHooks({
        action: 'hooks.register',
        target: { tool: 'agy', entry: fakeBin, target: fakeBin, configRoot, version: '1.5.27' },
        registrationId: 'r1',
        definition: {},
      }), /只读/)
    } finally {
      await ctx.fiber.dispose()
    }
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('AGY session.capture.list via node:sqlite (normal, ENOENT, corrupt DB) + export + snapshot codec', {
  category: 'unit',
  reason: 'Verifies fallback-free SQLite session capture, multi-chunk streaming export, and streaming JSONL inspect/verify/read-messages/extract with pagination.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'agy-adapter-capture-'))
  try {
    const fakeHome = join(root, 'home')
    const configRoot = join(fakeHome, '.gemini', 'antigravity-cli')
    const workspace = join(root, 'repo')
    await mkdir(configRoot, { recursive: true })
    await mkdir(workspace, { recursive: true })
    const fakeBin = await makeFakeAgyCli(root, { stateFile: join(root, 's.json') })

    const { factory: agyAdapter } = await loadPackedAgyFactory(root, '1.0.0-capture')
    const env = new AgentEnvironment({
      inherited: () => ({ ...process.env, HOME: fakeHome, USERPROFILE: fakeHome, ICODE_AGY_COMMAND: fakeBin }),
    })
    const { context: ctx } = observedTestContext('agy-adapter-capture-test')
    try {
      const install = (context: Context) => agyAdapter(context, { dataDir: join(root, 'data') }, env)
      install.inject = ['observe']
      await ctx.plugin(install)
      const service = ctx.get('agent-adapter-agy') as { call(input: unknown, callPlugin?: CallClientPlugin, caller?: { componentId: string }): Promise<any> }
      const owner = { adapterId: 'agy', instanceId: 'agy', environment: 'local' as const }
      const mgmtCaller = { componentId: 'agent-management' }
      const installation = { id: 'agy', configRoot }

      const emptyResult = await service.call({
        command: { action: 'session.capture.list', owner },
        installation,
      }, undefined, mgmtCaller)
      assert.deepEqual(emptyResult, { items: [] })

      const dbPath = join(configRoot, 'conversation_summaries.db')
      await writeFile(dbPath, 'NOT A VALID SQLITE DATABASE BYTES', 'utf8')
      await assert.rejects(() => service.call({
        command: { action: 'session.capture.list', owner },
        installation,
      }, undefined, mgmtCaller))
      await rm(dbPath, { force: true })

      const sidValid = 'aaaaaaaa-bbbb-4ccc-8ddd-111111111111'
      const sidMissing = 'aaaaaaaa-bbbb-4ccc-8ddd-222222222222'
      const sidSymlink = 'aaaaaaaa-bbbb-4ccc-8ddd-333333333333'
      const workspaceUri = pathToFileURL(workspace).href
      createAgySummariesDb(dbPath, [
        {
          conversation_id: sidValid,
          title: 'Build AGY Adapter',
          step_count: 14,
          last_modified_time: '2026-12-09 10:00:00.123456+00:00',
          workspace_uris: JSON.stringify([workspaceUri]),
        },
        {
          conversation_id: sidMissing,
          title: 'No Transcript Yet',
          step_count: 2,
          last_modified_time: '2026-12-09 09:00:00+00:00',
          workspace_uris: JSON.stringify([workspaceUri]),
        },
        {
          conversation_id: sidSymlink,
          title: 'Symlink Transcript',
          step_count: 3,
          last_modified_time: '2026-12-09 08:00:00+00:00',
          workspace_uris: JSON.stringify([workspaceUri]),
        },
      ])

      const bigPad = 'X'.repeat(140_000)
      const transcriptLines: Record<string, unknown>[] = [
        {
          step_index: 0,
          source: 'USER_EXPLICIT',
          type: 'USER_INPUT',
          status: 'DONE',
          created_at: '2026-12-09T09:58:00Z',
          content: '<USER_REQUEST>\nImplement AGY adapter\n</USER_REQUEST>\n<ADDITIONAL_METADATA>local time</ADDITIONAL_METADATA>\n<USER_SETTINGS_CHANGE>model</USER_SETTINGS_CHANGE>',
        },
        {
          step_index: 1,
          source: 'MODEL',
          type: 'PLANNER_RESPONSE',
          status: 'DONE',
          created_at: '2026-12-09T09:58:05Z',
          model: 'gemini-4-neon-high',
          input_tokens: 1200,
          cache_read_tokens: 300,
          output_tokens: 250,
          thinking: 'Planning implementation',
          content: 'Working on it: ' + bigPad,
          tool_calls: [{ name: 'write_file', args: { Path: join(workspace, 'src/index.ts') } }],
        },
        {
          step_index: 2,
          source: 'USER_EXPLICIT',
          type: 'USER_INPUT',
          status: 'DONE',
          created_at: '2026-12-09T09:59:00Z',
          content: 'Run tests now',
        },
        {
          step_index: 3,
          source: 'MODEL',
          type: 'PLANNER_RESPONSE',
          status: 'DONE',
          created_at: '2026-12-09T10:00:00Z',
          model: 'gemini-4-neon-high',
          input_tokens: 800,
          cache_read_tokens: 0,
          output_tokens: 150,
          content: 'All tests passed: ' + bigPad,
          tool_calls: [{ name: 'run_command', args: { CommandLine: 'npm test' } }],
        },
      ]
      const validTranscriptPath = await writeTranscript(configRoot, sidValid, transcriptLines)

      const symLogsDir = join(configRoot, 'brain', sidSymlink, '.system_generated', 'logs')
      await mkdir(symLogsDir, { recursive: true })
      await symlink(validTranscriptPath, join(symLogsDir, 'transcript_full.jsonl'))

      const listed = await service.call({
        command: { action: 'session.capture.list', owner },
        installation,
      }, undefined, mgmtCaller)
      assert.equal(listed.items.length, 1)
      assert.equal(listed.items[0].sessionId, sidValid)
      assert.ok(listed.items[0].watermark.startsWith('2026-12-09 10:00:00.123456+00:00:14:'))
      assert.equal(listed.items[0].cwd, workspace)
      assert.ok(listed.items[0].sizeBytes > 262144)

      const exportCaps = await service.call({
        command: { action: 'session.export.capabilities' },
        installation,
      }, undefined, mgmtCaller)
      assert.equal(exportCaps.format, 'agy-transcript-jsonl')
      assert.equal(exportCaps.schemaVersion, 1)
      assert.deepEqual(exportCaps.modes, ['full-stream'])
      assert.equal(exportCaps.nativeImport, false)
      assert.deepEqual(exportCaps.source.nativeOwner, owner)

      await assert.rejects(() => service.call({
        command: { action: 'session.export.open', sessionId: sidSymlink, mode: 'full-stream', expectedOwner: owner },
        installation,
      }, undefined, mgmtCaller), /permission-denied|symbolic/)

      const opened = await service.call({
        command: { action: 'session.export.open', sessionId: sidValid, mode: 'full-stream', expectedOwner: owner },
        installation,
      }, undefined, mgmtCaller)
      assert.ok(typeof opened.handle === 'string')

      const chunks: Buffer[] = []
      let offset = 0
      let finalMeta: any
      let pageCount = 0
      while (true) {
        const page = await service.call({
          command: { action: 'session.export.read', handle: opened.handle, offset },
          installation,
        }, undefined, mgmtCaller)
        pageCount++
        const buf = Buffer.from(page.data, 'base64')
        chunks.push(buf)
        offset = page.nextOffset
        if (page.done) {
          finalMeta = page.metadata
          break
        }
      }
      assert.ok(pageCount >= 2, 'should stream in multiple 256 KiB chunks')
      const exportedBytes = Buffer.concat(chunks)
      assert.equal(finalMeta.format, 'agy-transcript-jsonl')
      assert.equal(finalMeta.schemaVersion, 1)
      assert.equal(finalMeta.sessionId, sidValid)
      assert.equal(finalMeta.bytes, exportedBytes.length)
      assert.equal(finalMeta.sha256, sha256(exportedBytes))
      assert.equal(finalMeta.turnCounter, 2)

      const closed = await service.call({
        command: { action: 'session.export.close', handle: opened.handle },
        installation,
      }, undefined, mgmtCaller)
      assert.equal(closed.closed, true)

      const stagedFile = join(root, 'staged-snapshot.tmp')
      await writeFile(stagedFile, exportedBytes)

      const inspected = await service.call({
        command: { action: 'session.snapshot.inspect', owner, filePath: stagedFile },
      }, undefined, mgmtCaller)
      assert.equal(inspected.format, 'agy-transcript-jsonl')
      assert.equal(inspected.schemaVersion, 1)
      assert.equal(inspected.sessionId, sidValid)
      assert.equal(inspected.cwd, workspace)
      assert.equal(inspected.title, 'Build AGY Adapter')
      assert.equal(inspected.compatible, true)

      const verified = await service.call({
        command: {
          action: 'session.snapshot.verify',
          format: 'agy-transcript-jsonl',
          filePath: stagedFile,
          expected: {
            sha256: finalMeta.sha256,
            bytes: finalMeta.bytes,
            sessionId: sidValid,
            schemaVersion: 1,
            checkpoint: finalMeta.checkpoint,
            cwd: workspace,
          },
        },
      }, undefined, mgmtCaller)
      assert.equal(verified.ok, true)

      await assert.rejects(() => service.call({
        command: {
          action: 'session.snapshot.verify',
          format: 'agy-transcript-jsonl',
          filePath: stagedFile,
          expected: {
            sha256: '0'.repeat(64),
            bytes: finalMeta.bytes,
            sessionId: sidValid,
            schemaVersion: 1,
            checkpoint: finalMeta.checkpoint,
            cwd: workspace,
          },
        },
      }, undefined, mgmtCaller), /digest-mismatch/)

      const msgPage1 = await service.call({
        command: { action: 'session.snapshot.read-messages', format: 'agy-transcript-jsonl', filePath: stagedFile, offset: 0, limit: 2 },
      }, undefined, mgmtCaller)
      assert.equal(msgPage1.total, 4)
      assert.equal(msgPage1.messages.length, 2)
      assert.equal(msgPage1.messages[0].role, 'user')
      assert.equal(msgPage1.messages[0].content, 'Implement AGY adapter')
      assert.equal(msgPage1.next, 2)

      const msgPage2 = await service.call({
        command: { action: 'session.snapshot.read-messages', format: 'agy-transcript-jsonl', filePath: stagedFile, offset: 2, limit: 2 },
      }, undefined, mgmtCaller)
      assert.equal(msgPage2.messages.length, 2)
      assert.equal(msgPage2.next, undefined)

      const extPage1 = await service.call({
        command: { action: 'session.snapshot.extract', format: 'agy-transcript-jsonl', filePath: stagedFile, maxEvents: 2, maxTurns: 2 },
      }, undefined, mgmtCaller)
      assert.equal(extPage1.index.sessionId, sidValid)
      assert.equal(extPage1.index.agentTool, 'agy')
      assert.equal(extPage1.index.sourceFormat, 'agy-transcript-jsonl/v1')
      assert.equal(extPage1.index.modelId, 'gemini-4-neon-high')
      assert.equal(extPage1.index.turnCount, 2)
      assert.equal(extPage1.index.messageCount, 4)
      assert.equal(extPage1.index.totalTokens, 2700)
      assert.equal(extPage1.cwd, workspace)
      assert.equal(extPage1.eventsPage.events.length, 2)
      assert.equal(extPage1.eventsPage.nextCursor, 2)
      assert.equal(extPage1.domainTurnsPage.turns.length, 2)
      assert.equal(extPage1.domainTurnsPage.turns[0].content, 'Implement AGY adapter')
      assert.equal(extPage1.domainTurnsPage.nextCursor, 2)
      assert.ok(extPage1.domainTurnsPage.touchedFiles.includes(join(workspace, 'src/index.ts')))

      const extPage2 = await service.call({
        command: {
          action: 'session.snapshot.extract',
          format: 'agy-transcript-jsonl',
          filePath: stagedFile,
          eventCursor: extPage1.eventsPage.nextCursor,
          turnCursor: extPage1.domainTurnsPage.nextCursor,
          maxEvents: 10,
          maxTurns: 10,
        },
      }, undefined, mgmtCaller)
      assert.equal(extPage2.eventsPage.events.length, 4)
      assert.equal(extPage2.eventsPage.nextCursor, undefined)
      assert.equal(extPage2.domainTurnsPage.turns.length, 2)
      assert.equal(extPage2.domainTurnsPage.nextCursor, undefined)
    } finally {
      await ctx.fiber.dispose()
    }
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('AGY work launch (headless manual-required without leaking tokens, desktop launch) and session.import.capabilities', {
  category: 'unit',
  reason: 'Verifies work.capabilities, headless manual-required sanitization, desktop startTerminal handoff, context.capabilities, and session.import.capabilities returning nativeImport: false.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'agy-adapter-work-'))
  try {
    const fakeHome = join(root, 'home')
    const workspace = join(root, 'workspace')
    await mkdir(join(fakeHome, '.gemini', 'antigravity-cli'), { recursive: true })
    await mkdir(workspace, { recursive: true })
    const stateFile = join(root, 'acp-state.json')
    const fakeBin = await makeFakeAgyCli(root, { stateFile: join(root, 'acp-state.json'), version: '1.5.27' })

    const { factory: agyAdapter } = await loadPackedAgyFactory(root, '1.0.0-work')
    const headlessEnv: NodeJS.ProcessEnv = { ...process.env, HOME: fakeHome, USERPROFILE: fakeHome, ICODE_AGY_COMMAND: fakeBin }
    delete headlessEnv.DISPLAY
    delete headlessEnv.WAYLAND_DISPLAY
    const env = new AgentEnvironment({
      inherited: () => headlessEnv,
    })

    const fakeAuthCall: CallClientPlugin = async (componentId, input) => {
      if (componentId === 'auth-management' && (input as any)?.action === 'resolve-env') {
        return { env: { ICODE_TEAMS_AUTH_TOKEN: 'SECRET_TOKEN_NEVER_LEAK', ICODE_TEAMS_SAFE_FLAG: '1' } }
      }
      throw new Error(`unexpected plugin call: ${componentId}`)
    }

    const { context: ctxHeadless } = observedTestContext('agy-adapter-work-headless-test')
    let createdSessionId = ''
    try {
      const installHeadless = (context: Context) => agyAdapter(context, { dataDir: join(root, 'data-headless') }, env)
      installHeadless.inject = ['observe']
      await ctxHeadless.plugin(installHeadless)
      const service = ctxHeadless.get('agent-adapter-agy') as { call(input: unknown, callPlugin?: CallClientPlugin, caller?: { componentId: string }): Promise<any> }
      const execCaller = { componentId: 'agent-execution' }

      const importCaps = await service.call({ action: 'session.import.capabilities', owner: { adapterId: 'agy', instanceId: 'agy', environment: 'local' } }, undefined, execCaller)
      assert.deepEqual(importCaps, { contractVersion: 1, supported: false, nativeImport: false, reason: AGY_NATIVE_IMPORT_UNSUPPORTED_REASON })

      const workCaps = await service.call({ action: 'work.capabilities' }, undefined, execCaller)
      assert.equal(workCaps.status, 'supported')
      assert.equal(workCaps.nativePreparation, false)

      const ctxCaps = await service.call({ action: 'context.capabilities' }, undefined, execCaller)
      assert.equal(ctxCaps.contextPackage, true)
      assert.equal(ctxCaps.nativeImport, false)

      const started = await service.call({
        action: 'work.start',
        plan: {
          contractVersion: 1,
          cwd: workspace,
          mode: 'new',
          invocationContext: JSON.stringify({ requestId: 'req-1', componentId: 'team-collaboration' }),
        },
      }, fakeAuthCall, execCaller)
      assert.equal(started.status, 'requested')
      createdSessionId = started.native.sessionId
      assert.ok(createdSessionId)
      if (process.platform === 'linux') {
        assert.equal(started.handoff.kind, 'manual-required')
        assert.ok(started.handoff.instructions.includes('--resume'))
        assert.ok(started.handoff.instructions.includes(createdSessionId))
        assert.ok(!started.handoff.instructions.includes('SECRET_TOKEN_NEVER_LEAK'))
      }
    } finally {
      await ctxHeadless.fiber.dispose()
    }

    const launchedCalls: Array<{ invocation: any; options: any }> = []
    const mockStartTerminal = async (invocation: any, options: any) => {
      launchedCalls.push({ invocation, options })
      return { message: 'launched desktop terminal' }
    }
    const { context: ctxDesktop } = observedTestContext('agy-adapter-work-desktop-test')
    try {
      const installDesktop = (context: Context) => agyAdapter(context, { dataDir: join(root, 'data-desktop') }, env, mockStartTerminal as any)
      installDesktop.inject = ['observe']
      await ctxDesktop.plugin(installDesktop)
      const service = ctxDesktop.get('agent-adapter-agy') as { call(input: unknown, callPlugin?: CallClientPlugin, caller?: { componentId: string }): Promise<any> }
      const execCaller = { componentId: 'agent-execution' }

      const resumed = await service.call({
        action: 'work.session.resume',
        native: { adapterId: 'agy', instanceId: 'agy', environment: 'local', sessionId: createdSessionId, cwd: workspace },
      }, fakeAuthCall, execCaller)
      assert.equal(resumed.status, 'resumed')
      assert.equal(launchedCalls.length, 1)
      assert.deepEqual(launchedCalls[0]!.invocation.args.slice(-2), ['--resume', createdSessionId])
      assert.equal(launchedCalls[0]!.invocation.environment.ICODE_TEAMS_AUTH_TOKEN, 'SECRET_TOKEN_NEVER_LEAK')
    } finally {
      await ctxDesktop.fiber.dispose()
    }
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('AGY stateless self-describing export header, identical-body isolation, missing-header rejection, asymmetric pagination, and bounded extract', {
  category: 'unit',
  reason: 'Verifies P1 #4 and P1 #12: self-describing agy_export_header works across brand-new adapter instances without in-memory cache, identical bodies keep distinct identity/SHA-256, missing sessionId throws without UUID fabrication, asymmetric skipEvents/skipTurns pagination works, and domain turn content is bounded.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'agy-adapter-stateless-'))
  try {
    const fakeHome = join(root, 'home')
    const configRoot = join(fakeHome, '.gemini', 'antigravity-cli')
    const workspaceA = join(root, 'repo-a')
    const workspaceB = join(root, 'repo-b')
    await mkdir(configRoot, { recursive: true })
    await mkdir(workspaceA, { recursive: true })
    await mkdir(workspaceB, { recursive: true })
    const fakeBin = await makeFakeAgyCli(root, { stateFile: join(root, 's.json') })
    const { factory: agyAdapter } = await loadPackedAgyFactory(root, '1.0.0-stateless')

    const sidA = '11111111-aaaa-4bbb-8ccc-00000000000a'
    const sidB = '22222222-aaaa-4bbb-8ccc-00000000000b'
    const dbPath = join(configRoot, 'conversation_summaries.db')
    createAgySummariesDb(dbPath, [
      {
        conversation_id: sidA,
        title: 'Session Alpha',
        step_count: 4,
        last_modified_time: '2026-12-09 11:00:00+00:00',
        workspace_uris: JSON.stringify([pathToFileURL(workspaceA).href]),
      },
      {
        conversation_id: sidB,
        title: 'Session Beta',
        step_count: 4,
        last_modified_time: '2026-12-09 12:00:00+00:00',
        workspace_uris: JSON.stringify([pathToFileURL(workspaceB).href]),
      },
    ])

    const oversizedAssistantBody = 'Z'.repeat(AGY_MAX_DOMAIN_TURN_CONTENT_CHARS + 5_000)
    const identicalTranscriptLines: Record<string, unknown>[] = [
      {
        step_index: 0,
        source: 'USER_EXPLICIT',
        type: 'USER_INPUT',
        status: 'DONE',
        created_at: '2026-12-09T10:00:00Z',
        content: '<USER_REQUEST>\nFirst turn\n</USER_REQUEST>',
      },
      {
        step_index: 1,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: '2026-12-09T10:00:05Z',
        model: 'gemini-4-neon-high',
        input_tokens: 100,
        output_tokens: 50,
        content: oversizedAssistantBody,
        tool_calls: [{ name: 'write_file', args: { Path: join(workspaceA, 'a.ts') } }],
      },
      {
        step_index: 2,
        source: 'USER_EXPLICIT',
        type: 'USER_INPUT',
        status: 'DONE',
        created_at: '2026-12-09T10:01:00Z',
        content: '<USER_REQUEST>Second turn</USER_REQUEST>\nkeep this too',
      },
      {
        step_index: 3,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: '2026-12-09T10:01:10Z',
        model: 'gemini-4-neon-high',
        input_tokens: 200,
        output_tokens: 75,
        content: 'Second reply',
        tool_calls: [{ name: 'run_command', args: { CommandLine: 'npm test' } }],
      },
    ]
    await writeTranscript(configRoot, sidA, identicalTranscriptLines)
    await writeTranscript(configRoot, sidB, identicalTranscriptLines)

    const env = new AgentEnvironment({
      inherited: () => ({ ...process.env, HOME: fakeHome, USERPROFILE: fakeHome, ICODE_AGY_COMMAND: fakeBin }),
    })
    const owner = { adapterId: 'agy', instanceId: 'agy', environment: 'local' as const }
    const mgmtCaller = { componentId: 'agent-management' }
    const installation = { id: 'agy', configRoot }

    const exportSession = async (service: any, sessionId: string) => {
      const opened = await service.call({
        command: { action: 'session.export.open', sessionId, mode: 'full-stream', expectedOwner: owner },
        installation,
      }, undefined, mgmtCaller)
      const chunks: Buffer[] = []
      let offset = 0
      let metadata: any
      while (true) {
        const page = await service.call({
          command: { action: 'session.export.read', handle: opened.handle, offset },
          installation,
        }, undefined, mgmtCaller)
        chunks.push(Buffer.from(page.data, 'base64'))
        offset = page.nextOffset
        if (page.done) {
          metadata = page.metadata
          break
        }
      }
      await service.call({
        command: { action: 'session.export.close', handle: opened.handle },
        installation,
      }, undefined, mgmtCaller)
      return { bytes: Buffer.concat(chunks), metadata }
    }

    let exportA: { bytes: Buffer; metadata: any }
    let exportB: { bytes: Buffer; metadata: any }
    const { context: ctx1 } = observedTestContext('agy-stateless-exporter')
    try {
      const install1 = (context: Context) => agyAdapter(context, { dataDir: join(root, 'data-1') }, env)
      install1.inject = ['observe']
      await ctx1.plugin(install1)
      const exporter = ctx1.get('agent-adapter-agy') as any
      exportA = await exportSession(exporter, sidA)
      exportB = await exportSession(exporter, sidB)
    } finally {
      await ctx1.fiber.dispose()
    }

    assert.notEqual(exportA.metadata.sha256, exportB.metadata.sha256)
    assert.notEqual(exportA.metadata.checkpoint, exportB.metadata.checkpoint)
    assert.equal(exportA.metadata.bytes, exportA.bytes.length)
    assert.equal(exportA.metadata.sha256, sha256(exportA.bytes))
    assert.equal(exportB.metadata.bytes, exportB.bytes.length)
    assert.equal(exportB.metadata.sha256, sha256(exportB.bytes))

    const headerA = JSON.parse(exportA.bytes.toString('utf8').split('\n')[0]!)
    assert.equal(headerA.type, 'agy_export_header')
    assert.equal(headerA.schemaVersion, 1)
    assert.equal(headerA.sessionId, sidA)
    assert.equal(headerA.cwd, workspaceA)
    assert.equal(headerA.title, 'Session Alpha')
    assert.ok(typeof headerA.updatedAt === 'string')

    const stagedA = join(root, 'cross-machine-a.tmp')
    const stagedB = join(root, 'cross-machine-b.tmp')
    await writeFile(stagedA, exportA.bytes)
    await writeFile(stagedB, exportB.bytes)

    const { context: ctx2 } = observedTestContext('agy-stateless-reader')
    try {
      const install2 = (context: Context) => agyAdapter(context, { dataDir: join(root, 'data-2') }, env)
      install2.inject = ['observe']
      await ctx2.plugin(install2)
      const reader = ctx2.get('agent-adapter-agy') as any

      const inspectedA = await reader.call({
        command: { action: 'session.snapshot.inspect', owner, filePath: stagedA },
      }, undefined, mgmtCaller)
      assert.equal(inspectedA.sessionId, sidA)
      assert.equal(inspectedA.cwd, workspaceA)
      assert.equal(inspectedA.title, 'Session Alpha')
      assert.equal(inspectedA.checkpoint, exportA.metadata.checkpoint)
      assert.equal(inspectedA.compatible, true)

      const inspectedB = await reader.call({
        command: { action: 'session.snapshot.inspect', owner, filePath: stagedB },
      }, undefined, mgmtCaller)
      assert.equal(inspectedB.sessionId, sidB)
      assert.equal(inspectedB.cwd, workspaceB)
      assert.equal(inspectedB.title, 'Session Beta')
      assert.equal(inspectedB.checkpoint, exportB.metadata.checkpoint)
      assert.equal(inspectedB.compatible, true)

      await assert.rejects(() => reader.call({
        command: {
          action: 'session.snapshot.verify',
          format: 'agy-transcript-jsonl',
          filePath: stagedA,
          expected: {
            sha256: exportA.metadata.sha256,
            bytes: exportA.metadata.bytes,
            sessionId: sidA,
            schemaVersion: 1,
            checkpoint: 'f'.repeat(32),
            cwd: workspaceA,
          },
        },
      }, undefined, mgmtCaller), /digest-mismatch/)

      await assert.rejects(() => reader.call({
        command: {
          action: 'session.snapshot.verify',
          format: 'agy-transcript-jsonl',
          filePath: stagedA,
          expected: {
            sha256: exportA.metadata.sha256,
            bytes: exportA.metadata.bytes,
            sessionId: sidB,
            schemaVersion: 1,
            checkpoint: exportA.metadata.checkpoint,
            cwd: workspaceA,
          },
        },
      }, undefined, mgmtCaller), /digest-mismatch/)

      await assert.rejects(() => reader.call({
        command: {
          action: 'session.snapshot.verify',
          format: 'agy-transcript-jsonl',
          filePath: stagedA,
          expected: {
            sha256: exportA.metadata.sha256,
            bytes: exportA.metadata.bytes,
            sessionId: sidA,
            schemaVersion: 1,
            checkpoint: exportA.metadata.checkpoint,
            cwd: workspaceB,
          },
        },
      }, undefined, mgmtCaller), /digest-mismatch/)

      const orphanRaw = join(root, 'orphan-raw.jsonl')
      await writeFile(orphanRaw, identicalTranscriptLines.map(item => JSON.stringify(item)).join('\n') + '\n', 'utf8')
      await assert.rejects(() => reader.call({
        command: { action: 'session.snapshot.inspect', owner, filePath: orphanRaw },
      }, undefined, mgmtCaller), /invalid-snapshot: missing AGY sessionId/)
      await assert.rejects(() => reader.call({
        command: { action: 'session.snapshot.extract', format: 'agy-transcript-jsonl', filePath: orphanRaw },
      }, undefined, mgmtCaller), /invalid-snapshot: missing AGY sessionId/)

      const badBrainLogs = join(configRoot, 'brain', 'not-a-valid-uuid', '.system_generated', 'logs')
      await mkdir(badBrainLogs, { recursive: true })
      const badBrainFile = join(badBrainLogs, 'transcript_full.jsonl')
      await writeFile(badBrainFile, identicalTranscriptLines.map(item => JSON.stringify(item)).join('\n') + '\n', 'utf8')
      await assert.rejects(() => reader.call({
        command: { action: 'session.snapshot.inspect', owner, filePath: badBrainFile },
      }, undefined, mgmtCaller), /invalid-snapshot: missing AGY sessionId/)

      const rawCanonicalPath = join(configRoot, 'brain', sidA, '.system_generated', 'logs', 'transcript_full.jsonl')
      const rawInspected = await reader.call({
        command: { action: 'session.snapshot.inspect', owner, filePath: rawCanonicalPath },
      }, undefined, mgmtCaller)
      assert.equal(rawInspected.sessionId, sidA)
      assert.equal(rawInspected.cwd, workspaceA)

      const turnsOnly = await reader.call({
        command: {
          action: 'session.snapshot.extract',
          format: 'agy-transcript-jsonl',
          filePath: stagedA,
          skipEvents: true,
          maxTurns: 2,
        },
      }, undefined, mgmtCaller)
      assert.equal(turnsOnly.index.sessionId, sidA)
      assert.equal(turnsOnly.index.totalTokens, 425)
      assert.equal(turnsOnly.index.messageCount, 4)
      assert.equal(turnsOnly.index.turnCount, 2)
      assert.deepEqual(turnsOnly.eventsPage, {
        events: [],
        firstSequence: 0,
        lastSequence: 0,
        unparsedCount: 0,
        gapCount: 0,
        completeness: 'complete',
      })
      assert.equal(turnsOnly.domainTurnsPage.turns.length, 2)
      assert.equal(turnsOnly.domainTurnsPage.nextCursor, 2)
      assert.equal(turnsOnly.domainTurnsPage.turns[1].content.length, AGY_MAX_DOMAIN_TURN_CONTENT_CHARS)

      const eventsOnly = await reader.call({
        command: {
          action: 'session.snapshot.extract',
          format: 'agy-transcript-jsonl',
          filePath: stagedA,
          skipTurns: true,
          maxEvents: 2,
        },
      }, undefined, mgmtCaller)
      assert.equal(eventsOnly.eventsPage.events.length, 2)
      assert.equal(eventsOnly.eventsPage.nextCursor, 2)
      assert.deepEqual(eventsOnly.domainTurnsPage, { turns: [], touchedFiles: [] })

      const eventsPage2 = await reader.call({
        command: {
          action: 'session.snapshot.extract',
          format: 'agy-transcript-jsonl',
          filePath: stagedA,
          eventCursor: 2,
          maxEvents: 10,
        },
      }, undefined, mgmtCaller)
      assert.equal(eventsPage2.eventsPage.events.length, 4)
      assert.equal(eventsPage2.eventsPage.unparsedCount, 0)
      assert.equal(eventsPage2.eventsPage.gapCount, 0)
      assert.equal(eventsPage2.eventsPage.nextCursor, undefined)
      assert.deepEqual(eventsPage2.domainTurnsPage, { turns: [], touchedFiles: [] })

      const turnsPage2 = await reader.call({
        command: {
          action: 'session.snapshot.extract',
          format: 'agy-transcript-jsonl',
          filePath: stagedA,
          turnCursor: 2,
          maxTurns: 10,
        },
      }, undefined, mgmtCaller)
      assert.deepEqual(turnsPage2.eventsPage, {
        events: [],
        firstSequence: 0,
        lastSequence: 0,
        unparsedCount: 0,
        gapCount: 0,
        completeness: 'complete',
      })
      assert.equal(turnsPage2.domainTurnsPage.turns.length, 2)
      assert.equal(turnsPage2.domainTurnsPage.turns[0].content, '<USER_REQUEST>Second turn</USER_REQUEST>\nkeep this too')
      assert.equal(turnsPage2.domainTurnsPage.nextCursor, undefined)

      const hugeFile = join(root, 'over-512mib.jsonl')
      await writeFile(hugeFile, '{}\n', 'utf8')
      await truncate(hugeFile, SESSION_SNAPSHOT_MAX_BYTES + 1)
      await assert.rejects(() => reader.call({
        command: { action: 'session.snapshot.inspect', owner, filePath: hugeFile },
      }, undefined, mgmtCaller), /capacity-exceeded/)
      await assert.rejects(() => reader.call({
        command: { action: 'session.snapshot.extract', format: 'agy-transcript-jsonl', filePath: hugeFile },
      }, undefined, mgmtCaller), /capacity-exceeded/)
    } finally {
      await ctx2.fiber.dispose()
    }
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('AGY SQLite per-row resilience for remote/WSL file:// URIs and malformed workspace_uris JSON', {
  category: 'unit',
  reason: 'Verifies P1 #13: one row with file://wsl.localhost/... or file://remote-host/... or malformed [-prefixed workspace_uris never crashes session.capture.list.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'agy-adapter-sqlite-rows-'))
  try {
    const fakeHome = join(root, 'home')
    const configRoot = join(fakeHome, '.gemini', 'antigravity-cli')
    const workspace = join(root, 'local-repo')
    await mkdir(configRoot, { recursive: true })
    await mkdir(workspace, { recursive: true })
    const fakeBin = await makeFakeAgyCli(root, { stateFile: join(root, 's.json') })
    const { factory: agyAdapter } = await loadPackedAgyFactory(root, '1.0.0-sqlite-rows')

    const sidLocal = '33333333-1111-4222-8333-000000000001'
    const sidWsl = '33333333-1111-4222-8333-000000000002'
    const sidRemote = '33333333-1111-4222-8333-000000000003'
    const sidMalformed = '33333333-1111-4222-8333-000000000004'

    createAgySummariesDb(join(configRoot, 'conversation_summaries.db'), [
      {
        conversation_id: sidLocal,
        title: 'Local Repo',
        step_count: 2,
        last_modified_time: '2026-12-09 12:00:00+00:00',
        workspace_uris: JSON.stringify([pathToFileURL(workspace).href]),
      },
      {
        conversation_id: sidWsl,
        title: 'WSL Repo',
        step_count: 2,
        last_modified_time: '2026-12-09 11:00:00+00:00',
        workspace_uris: JSON.stringify(['file://wsl.localhost/Ubuntu/home/dev/repo']),
      },
      {
        conversation_id: sidRemote,
        title: 'Remote Host Repo',
        step_count: 2,
        last_modified_time: '2026-12-09 10:00:00+00:00',
        workspace_uris: JSON.stringify(['file://remote-host/share/repo']),
      },
      {
        conversation_id: sidMalformed,
        title: 'Malformed Bracket String',
        step_count: 2,
        last_modified_time: '2026-12-09 09:00:00+00:00',
        workspace_uris: '[not valid json at all',
      },
    ])

    const sampleLine = [{ step_index: 0, type: 'USER_INPUT', source: 'USER_EXPLICIT', content: 'hello' }]
    await writeTranscript(configRoot, sidLocal, sampleLine)
    await writeTranscript(configRoot, sidWsl, sampleLine)
    await writeTranscript(configRoot, sidRemote, sampleLine)
    await writeTranscript(configRoot, sidMalformed, sampleLine)

    const env = new AgentEnvironment({
      inherited: () => ({ ...process.env, HOME: fakeHome, USERPROFILE: fakeHome, ICODE_AGY_COMMAND: fakeBin }),
    })
    const { context: ctx } = observedTestContext('agy-sqlite-row-resilience')
    try {
      const install = (context: Context) => agyAdapter(context, { dataDir: join(root, 'data') }, env)
      install.inject = ['observe']
      await ctx.plugin(install)
      const service = ctx.get('agent-adapter-agy') as any
      const listed = await service.call({
        command: { action: 'session.capture.list', owner: { adapterId: 'agy', instanceId: 'agy', environment: 'local' } },
        installation: { id: 'agy', configRoot },
      }, undefined, { componentId: 'agent-management' })

      assert.equal(listed.items.length, 4)
      const byId = new Map<string, any>(listed.items.map((item: any) => [item.sessionId, item]))
      assert.equal(byId.get(sidLocal).cwd, workspace)
      assert.equal(byId.get(sidWsl).cwd, undefined)
      assert.equal(byId.get(sidRemote).cwd, undefined)
      assert.equal(byId.get(sidMalformed).cwd, undefined)
    } finally {
      await ctx.fiber.dispose()
    }
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('AGY custom configRoot propagation, absolute AGY_APP_DATA_DIR guard, and Windows npm shim verification', {
  category: 'unit',
  reason: 'Verifies P1 #14: custom configRoot (ICODE_AGY_CONFIG_ROOT and absolute AGY_APP_DATA_DIR) propagates safe --gemini-dir + relative --app-data-dir and GEMINI_DIR/AGY_APP_DATA_DIR in both work.start and work.session.resume (desktop & headless Linux), and validates Windows npm .cmd shim resolution.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'agy-adapter-config-prop-'))
  try {
    const fakeHome = join(root, 'home')
    const customParent = join(root, 'custom-gemini-root')
    const customAppDirName = 'isolated-agy'
    const customConfigRoot = join(customParent, customAppDirName)
    const workspace = join(root, 'workspace')
    await mkdir(fakeHome, { recursive: true })
    await mkdir(customConfigRoot, { recursive: true })
    await mkdir(workspace, { recursive: true })

    const winShimDir = join(root, 'win-shim')
    await mkdir(winShimDir, { recursive: true })
    const cmdShim = await writeFakeAgyNpmShim(winShimDir, 'console.log("1.5.27")\n')
    await writeFile(join(winShimDir, 'node.exe'), 'fake-node', 'utf8')
    const winLaunch = await resolveAgyLaunch(cmdShim, cmdShim, {}, 'win32')
    assert.equal(winLaunch.command, join(winShimDir, 'node.exe'))
    assert.equal(winLaunch.args.length, 1)
    assert.ok(winLaunch.args[0]!.endsWith(join('node_modules', '@antigravity', 'cli', 'bin', 'agy.mjs')))

    const absAppEnv: NodeJS.ProcessEnv = { HOME: fakeHome, USERPROFILE: fakeHome, AGY_APP_DATA_DIR: customConfigRoot }
    assert.equal(resolveAgyConfigRoot(absAppEnv), customConfigRoot)
    const safeArgs = resolveAgyConfigArgs(customConfigRoot, absAppEnv)
    assert.deepEqual(safeArgs, ['--gemini-dir', customParent, '--app-data-dir', customAppDirName])
    const safeEnv = resolveAgyConfigEnv(customConfigRoot, absAppEnv)
    assert.deepEqual(safeEnv, { GEMINI_DIR: customParent, AGY_APP_DATA_DIR: customAppDirName })
    assert.equal(isAbsolute(safeEnv.AGY_APP_DATA_DIR!), false)

    const defaultRoot = join(fakeHome, '.gemini', 'antigravity-cli')
    const absDefaultEnv: NodeJS.ProcessEnv = { HOME: fakeHome, USERPROFILE: fakeHome, AGY_APP_DATA_DIR: defaultRoot }
    const normalizedDefault = resolveAgyConfigEnv(defaultRoot, absDefaultEnv)
    assert.equal(normalizedDefault.GEMINI_DIR, join(fakeHome, '.gemini'))
    assert.equal(normalizedDefault.AGY_APP_DATA_DIR, 'antigravity-cli')
    assert.equal(isAbsolute(normalizedDefault.AGY_APP_DATA_DIR!), false)

    const stateFile = join(root, 'acp-state.json')
    const fakeBin = await makeFakeAgyCli(root, { stateFile, version: '1.5.27' })
    const { factory: agyAdapter } = await loadPackedAgyFactory(root, '1.0.0-config-prop')
    const fakeAuthCall: CallClientPlugin = async (componentId, input) => {
      if (componentId === 'auth-management' && (input as any)?.action === 'resolve-env') {
        return { env: { ICODE_TEAMS_AUTH_TOKEN: 'SECRET_TOKEN_XYZ' } }
      }
      throw new Error(`unexpected plugin call: ${componentId}`)
    }
    const execCaller = { componentId: 'agent-execution' }

    const customHeadlessEnv: NodeJS.ProcessEnv = {
      ...process.env,
      HOME: fakeHome,
      USERPROFILE: fakeHome,
      ICODE_AGY_COMMAND: fakeBin,
      ICODE_AGY_CONFIG_ROOT: customConfigRoot,
    }
    delete customHeadlessEnv.DISPLAY
    delete customHeadlessEnv.WAYLAND_DISPLAY
    const headlessAgentEnv = new AgentEnvironment({ inherited: () => customHeadlessEnv })

    let sessionId = ''
    const { context: ctxHeadless } = observedTestContext('agy-custom-root-headless')
    try {
      const install = (context: Context) => agyAdapter(context, { dataDir: join(root, 'data-headless') }, headlessAgentEnv)
      install.inject = ['observe']
      await ctxHeadless.plugin(install)
      const service = ctxHeadless.get('agent-adapter-agy') as any

      const started = await service.call({
        action: 'work.start',
        plan: {
          contractVersion: 1,
          cwd: workspace,
          mode: 'new',
          invocationContext: JSON.stringify({ requestId: 'req-custom-1', componentId: 'team-collaboration' }),
        },
      }, fakeAuthCall, execCaller)
      assert.equal(started.status, 'requested')
      sessionId = started.native.sessionId
      assert.ok(sessionId)
      if (process.platform === 'linux') {
        assert.equal(started.handoff.kind, 'manual-required')
        assert.ok(started.handoff.instructions.includes(`GEMINI_DIR='${customParent}'`))
        assert.ok(started.handoff.instructions.includes(`AGY_APP_DATA_DIR='${customAppDirName}'`))
        assert.ok(started.handoff.instructions.includes(`'--gemini-dir' '${customParent}' '--app-data-dir' '${customAppDirName}'`))
        assert.ok(!started.handoff.instructions.includes('SECRET_TOKEN_XYZ'))
      }

      const resumed = await service.call({
        action: 'work.session.resume',
        native: { adapterId: 'agy', instanceId: 'agy', environment: 'local', sessionId, cwd: workspace },
      }, fakeAuthCall, execCaller)
      if (process.platform === 'linux') {
        assert.equal(resumed.status, 'manual-required')
        assert.ok(resumed.instructions.includes(`GEMINI_DIR='${customParent}'`))
        assert.ok(resumed.instructions.includes(`AGY_APP_DATA_DIR='${customAppDirName}'`))
        assert.ok(resumed.instructions.includes(`'--gemini-dir' '${customParent}' '--app-data-dir' '${customAppDirName}'`))
        assert.ok(!resumed.instructions.includes('SECRET_TOKEN_XYZ'))
      }
    } finally {
      await ctxHeadless.fiber.dispose()
    }

    const absDesktopEnv: NodeJS.ProcessEnv = {
      ...process.env,
      HOME: fakeHome,
      USERPROFILE: fakeHome,
      ICODE_AGY_COMMAND: fakeBin,
      AGY_APP_DATA_DIR: customConfigRoot,
    }
    const desktopAgentEnv = new AgentEnvironment({ inherited: () => absDesktopEnv })
    const launchedCalls: Array<{ invocation: any; options: any }> = []
    const mockStartTerminal = async (invocation: any, options: any) => {
      launchedCalls.push({ invocation, options })
      return { message: 'launched desktop terminal' }
    }
    const { context: ctxDesktop } = observedTestContext('agy-custom-root-desktop')
    try {
      const install = (context: Context) => agyAdapter(context, { dataDir: join(root, 'data-desktop') }, desktopAgentEnv, mockStartTerminal as any)
      install.inject = ['observe']
      await ctxDesktop.plugin(install)
      const service = ctxDesktop.get('agent-adapter-agy') as any

      const started = await service.call({
        action: 'work.start',
        plan: {
          contractVersion: 1,
          cwd: workspace,
          mode: 'new',
          invocationContext: JSON.stringify({ requestId: 'req-custom-2', componentId: 'team-collaboration' }),
        },
      }, fakeAuthCall, execCaller)
      assert.equal(started.status, 'requested')
      assert.equal(launchedCalls.length, 1)
      const startInv = launchedCalls[0]!.invocation
      assert.equal(startInv.environment.GEMINI_DIR, customParent)
      assert.equal(startInv.environment.AGY_APP_DATA_DIR, customAppDirName)
      assert.equal(isAbsolute(startInv.environment.AGY_APP_DATA_DIR), false)
      assert.equal(startInv.args[startInv.args.indexOf('--gemini-dir') + 1], customParent)
      assert.equal(startInv.args[startInv.args.indexOf('--app-data-dir') + 1], customAppDirName)

      const resumed = await service.call({
        action: 'work.session.resume',
        native: { adapterId: 'agy', instanceId: 'agy', environment: 'local', sessionId: started.native.sessionId, cwd: workspace },
      }, fakeAuthCall, execCaller)
      assert.equal(resumed.status, 'resumed')
      assert.equal(launchedCalls.length, 2)
      const resumeInv = launchedCalls[1]!.invocation
      assert.equal(resumeInv.environment.GEMINI_DIR, customParent)
      assert.equal(resumeInv.environment.AGY_APP_DATA_DIR, customAppDirName)
      assert.equal(isAbsolute(resumeInv.environment.AGY_APP_DATA_DIR), false)
      assert.equal(resumeInv.args[resumeInv.args.indexOf('--gemini-dir') + 1], customParent)
      assert.equal(resumeInv.args[resumeInv.args.indexOf('--app-data-dir') + 1], customAppDirName)
      assert.deepEqual(resumeInv.args.slice(-2), ['--resume', started.native.sessionId])
    } finally {
      await ctxDesktop.fiber.dispose()
    }
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

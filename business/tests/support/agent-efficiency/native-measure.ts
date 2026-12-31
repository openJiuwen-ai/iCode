// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { appendFile, mkdir, readFile, realpath, writeFile } from 'node:fs/promises'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import { createHash } from 'node:crypto'
import { ChrysNativeSessions } from '../../../domain/agent-adapter-icode/src/client/native-sessions.js'
import { bindSessionInvocation } from '../../../domain/agent-adapter-icode/src/client/session-invocation.js'
import { checkedBusinessInvocationContext } from '@icode-teams/plugin-sdk/foundation/agent-runtime/cli-scope'
import { preparationReader } from '../../../foundation/agent-execution/src/client/preparation-reader.js'
import { inspectChrys } from '../../../domain/agent-adapter-icode/src/client/discovery.js'
import { measurementInvocation } from './invocation.js'
import { approvedMeasurementRequest } from '../../../../engineering/testing/agent-efficiency/approval.js'
import { estimatedTokens, sessionMessageMetrics, traceMetrics, type MeasurementEvent } from '../../../../engineering/testing/agent-efficiency/metrics.js'

if (process.argv.length !== 4 || process.argv[2] !== '--allow-paid-model') throw new Error('Usage: node --import tsx business/tests/support/agent-efficiency/native-measure.ts --allow-paid-model /absolute/config.json')
interface Config { output: string; cli: string; skill: string; entry: string; productModel: string; productModelLabel: string; role: string; baselineCommit: string; candidateCommit: string; variant: string; samples: number; context: unknown; turns: Array<{ scenario: string; message: string }>; workingDirectory?: string; providedContext?: Record<string, unknown>; backendLog?: string; approvedCliPaths?: string[][] }
const config = JSON.parse(await readFile(process.argv[3], 'utf8')) as Config
for (const key of ['output', 'cli', 'skill', 'entry'] as const) if (!isAbsolute(config[key])) throw new Error(`${key} must be absolute`)
if (!Number.isInteger(config.samples) || config.samples < 1 || config.samples > 3 || !config.productModel || !config.productModelLabel || !config.role || !config.variant || !/^[a-f0-9]{40}$/.test(config.baselineCommit) || !/^[a-f0-9]{40}$/.test(config.candidateCommit) || !Array.isArray(config.turns) || config.turns.length < 1 || config.turns.length > 5) throw new Error('Explicit model, source commits and 1–3 samples with 1–5 business turns plus preparation are required')
const basis = checkedBusinessInvocationContext(config.context), skill = await readFile(config.skill, 'utf8')
if (config.workingDirectory && (!isAbsolute(config.workingDirectory) || config.samples !== 1 || config.workingDirectory !== basis.source.cwd)) throw new Error('An original Owner workspace requires one sample and the exact provided directory')
const approvedCliPaths = config.approvedCliPaths ?? [['business', 'collaboration', 'configuration', 'read'], ['business', 'collaboration', 'task', 'read'], ['business', 'workflow', 'shared', 'list'], ['business', 'workflow', 'shared', 'read'], ['business', 'workflow', 'templates'], ['business', 'workflow', 'template', 'read']]
if (!Array.isArray(approvedCliPaths) || approvedCliPaths.some(path => !Array.isArray(path) || path[0] !== 'business' || path.some(part => typeof part !== 'string' || !/^[a-z][a-z-]*$/.test(part)))) throw new Error('Explicit direct business CLI paths are required')
const spec = JSON.parse(await readFile(new URL('../../../../engineering/testing/agent-efficiency/scenarios.json', import.meta.url), 'utf8'))
for (const turn of config.turns) if (!spec.scenarios.some((scenario: { id: string }) => scenario.id === turn.scenario) || typeof turn.message !== 'string' || !turn.message.trim()) throw new Error('Unknown or empty scenario')
const inspected = await inspectChrys(config.entry)
if (!inspected.version || !inspected.paths.config?.path) throw new Error('Product installation version/config path is unverified')
const appVersion = inspected.version, output = resolve(config.output)
await mkdir(dirname(output), { recursive: true })
await mkdir(output, { mode: 0o700 })
const quote = (value: string) => "'" + value.replaceAll("'", "'\\''") + "'"
const jsonLines = async (path: string): Promise<Record<string, any>[]> => { try { return (await readFile(path, 'utf8')).split('\n').filter(Boolean).map(line => JSON.parse(line)) } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []; throw error } }
for (let sample = 1; sample <= config.samples; sample++) {
  const sampleStarted = Date.now()
  const folder = join(output, String(sample)), cwd = config.workingDirectory ?? join(folder, 'workspace'), sessionRoot = join(folder, 'native'), cliLog = join(folder, 'cli.jsonl')
  await mkdir(folder); await mkdir(cwd, { recursive: true }); await mkdir(sessionRoot)
  const wrapper = join(folder, 'cli-proxy.mjs'), boundCli = join(folder, 'teams-cli')
  await writeFile(wrapper, `import {spawn} from 'node:child_process';import {appendFileSync} from 'node:fs';const start=Date.now();let out=0,err=0;const args=process.argv.slice(2);const child=spawn(${JSON.stringify(config.cli)},args,{stdio:['ignore','pipe','pipe']});child.stdout.on('data',b=>{out+=b.length;process.stdout.write(b)});child.stderr.on('data',b=>{err+=b.length;process.stderr.write(b)});child.on('error',()=>{process.exitCode=1});child.on('close',code=>{appendFileSync(${JSON.stringify(cliLog)},JSON.stringify({at:new Date().toISOString(),argv:args,durationMs:Date.now()-start,exitCode:code,stdoutBytes:out,stderrBytes:err})+'\\n',{mode:0o600});process.exitCode=code??1});`)
  await writeFile(boundCli, '#!/bin/sh\nexec ' + quote(process.execPath) + ' ' + quote(wrapper) + ' "$@"\n', { mode: 0o700 })
  await writeFile(join(cwd, 'AGENTS.md'), `Use ${boundCli} and the original provided business scope. Read starting Skill ${config.skill} once, then the relevant scene topic on demand. Other normally discoverable Skills remain available when a legitimate task needs them; scene topics are hints, not a whitelist. Do only the requested action. Do not inspect global settings, credentials, source, other projects or home directories, and do not communicate externally.\n`, { flag: 'wx', mode: 0o600 })
  const environment = { CHRYS_SESSION_ROOT_DIR: sessionRoot, CHRYS_SESSION_TITLE_AUTO: '0', ICODE_TEAMS_CLI: boundCli, ICODE_TEAMS_WORK_CONTEXT: '', ICODE_TEAMS_CONTEXT_PACKAGE: '', ICODE_TEAMS_INVOCATION_CONTEXT: '' }
  const installation = { ...inspected, entry: config.entry, target: await realpath(config.entry), environment, paths: { ...inspected.paths, sessionRoot: { path: sessionRoot, confidence: 'verified' as const } } }
  let sessionId = '', sessionDir = '', invocation: Record<string, string> = {}, native: ChrysNativeSessions | undefined
  const turns: unknown[] = [], approvals: unknown[] = [], refusedRequests: unknown[] = []
  const sampleBackendStart = config.backendLog ? (await jsonLines(config.backendLog)).length : 0
  const manifest = { contractVersion: 1, variant: config.variant, sample, appVersion, requestedProductModel: config.productModel, productModelLabel: config.productModelLabel, role: config.role, baselineCommit: config.baselineCommit, candidateCommit: config.candidateCommit, skillSha256: createHash('sha256').update(skill).digest('hex'), entryEstimatedTokens: estimatedTokens(skill), sessionId, sessionRoot, approvedCliPaths, approvals, refusedRequests, turns }
  let preparationCalls = 0
  const reader = await preparationReader(async request => {
    if (request.operation !== 'bind') throw new Error('This provided-context fixture has no ContextPackage acknowledgement')
    preparationCalls++
    return { scope: basis.scope, ...(config.providedContext ? { businessContext: config.providedContext } : {}), invocation: JSON.parse(invocation.ICODE_TEAMS_INVOCATION_CONTEXT), cliCommand: boundCli, guidance: { path: config.skill, sha256: manifest.skillSha256 }, reading: 'Read the program-provided fixture scope; no business context API, WorkContext or ContextPackage adoption is claimed.', afterPreparation: 'Reply with the scope goal briefly. This fixed reader retires now; later requests use the bound Teams CLI. Read the exact selected Skill only on the next normal user request.', scopeFixed: true }
  })
  let initialOpen = true, readerOpen = true
  const initial = new ChrysNativeSessions({ entry: config.entry, version: appVersion, environment, processCwd: cwd, preparationReader: reader.endpoint })
  const runTurn = async (service: ChrysNativeSessions, turn: { scenario: string; message: string }, temperature: string) => {
    let before: any
    try { before = JSON.parse(await readFile(join(sessionDir, 'session.json'), 'utf8')) }
    catch (error) { if (temperature !== 'preparation' || (error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; before = { state: { messages: [], turn_counter: 0 } } }
    const cliBefore = (await jsonLines(cliLog)).length, backendBefore = config.backendLog ? (await jsonLines(config.backendLog)).length : 0, preparationBefore = preparationCalls, started = Date.now()
    await service.call({ action: 'native.send', sessionId, message: turn.message })
    for (;;) {
      const state = await service.call({ action: 'native.read', sessionId }) as any
      for (const request of state.requests) {
        const approved = approvedMeasurementRequest(request, temperature === 'preparation', { ICODE_TEAMS_CLI: boundCli, ICODE_TEAMS_INVOCATION_CONTEXT: invocation.ICODE_TEAMS_INVOCATION_CONTEXT }, approvedCliPaths)
        if (!approved) { refusedRequests.push({ scenario: turn.scenario, temperature, requestId: request.id, kind: request.kind, toolCall: request.toolCall, title: request.title }); throw new Error('Native requested an undeclared command or user input; retained for review') }
        const once = request.decisions?.find((decision: { id: string; label: string }) => decision.id === 'allow' && decision.label === 'Allow once')
        if (!once) throw new Error('No single-command approval is available')
        approvals.push({ scenario: turn.scenario, requestId: request.id, toolCall: request.toolCall, title: request.title, decision: once.id })
        await service.call({ action: 'native.respond', sessionId, requestId: request.id, response: { decision: once.id } })
      }
      if (state.connection !== 'connected' || state.session.status === 'error') throw new Error('Native turn failed/disconnected')
      const userIndex = state.items.findLastIndex((item: any) => item.kind === 'user' && item.text === turn.message)
      if (state.session.status === 'idle' && userIndex >= 0 && state.items.slice(userIndex + 1).some((item: any) => item.kind === 'assistant' && item.text.trim())) break
      if (Date.now() - started > 180000) { await service.call({ action: 'native.cancel', sessionId }); throw new Error('Native turn timeout; original evidence retained') }
      await new Promise(resolve => setTimeout(resolve, 300))
    }
    const after = JSON.parse(await readFile(join(sessionDir, 'session.json'), 'utf8')), messages = after.state.messages.slice(before.state.messages.length)
    const events = await jsonLines(join(sessionDir, 'trajectory/events.jsonl')) as unknown as MeasurementEvent[], turnId = events.findLast(event => event.event_type === 'turn.started')?.turn_id
    const turnEvents = events.filter(event => event.turn_id === turnId)
    const productModels = turnEvents.filter(event => event.event_type === 'model.exchange.started').map(event => { const payload = event.payload as Record<string, unknown> | undefined; return Object.fromEntries(['model_profile_id', 'provider', 'request_model', 'model_profile_fingerprint', 'agent_profile_id'].filter(key => typeof payload?.[key] === 'string').map(key => [key, payload![key]])) })
    const metrics = traceMetrics(turnEvents), cli = (await jsonLines(cliLog)).slice(cliBefore), backend = config.backendLog ? (await jsonLines(config.backendLog)).slice(backendBefore) : null
    const row = { scenario: turn.scenario, temperature, elapsedMs: Date.now() - started, ...metrics, ...sessionMessageMetrics(messages), modelTurns: after.state.turn_counter - before.state.turn_counter, actualProductModel: after.meta.model_id, productModels, actualRole: after.meta.agent_profile,
      cliSubprocesses: cli.length, cliErrors: cli.filter(call => call.exitCode !== 0).length, cliStdoutBytes: cli.reduce((sum, call) => sum + call.stdoutBytes, 0), cli, preparationReaderCalls: preparationCalls - preparationBefore, preparationReaderCallsTotal: preparationCalls,
      backendCalls: backend ?? 'missing', businessCalls: backend ? backend.filter(call => call.kind === 'business').length : null, backendPeerCalls: backend ? backend.filter(call => call.kind === 'peer').length : null }
    turns.push(row); await writeFile(join(folder, 'measurements.json'), JSON.stringify(manifest, null, 2), { mode: 0o600 })
    await appendFile(join(output, 'index.jsonl'), JSON.stringify({ sample, scenario: turn.scenario, temperature, file: join(folder, 'measurements.json') }) + '\n', { mode: 0o600 })
    console.log(JSON.stringify({ sample, scenario: turn.scenario, temperature, elapsedMs: row.elapsedMs, modelTools: row.modelFunctionCalls, cliSubprocesses: row.cliSubprocesses, usage: row.providerUsage }))
  }
  try {
    const created = await initial.call({ action: 'native.create', cwd, parameters: { role: config.role, model: config.productModel, approval: 'manual' } }) as { session: { id: string } }
    sessionId = created.session.id; manifest.sessionId = sessionId; sessionDir = join(sessionRoot, 'sessions', sessionId.replaceAll('-', '').slice(0, 12))
    invocation = measurementInvocation(basis, { sessionId, cwd, entry: config.entry, cli: boundCli })
    await runTurn(initial, { scenario: 'provided-context-preparation', message: '这是隔离的 Teams 只读测量。当前只用 read_fixed_context 的 bind 读取程序已提供的固定范围，然后用一句话说明目标；不要确认 ContextPackage，不加载 Skill、调用其他工具或执行业务动作。' }, 'preparation')
    await initial.dispose(); initialOpen = false; await reader.close(); readerOpen = false
    await bindSessionInvocation(join(folder, 'adapter'), installation, { sessionId, cwd }, invocation)
    native = new ChrysNativeSessions({ entry: config.entry, version: appVersion, environment: { ...environment, ...invocation }, processCwd: cwd })
    await native.call({ action: 'native.resume', sessionId, cwd })
    for (const [index, turn] of config.turns.entries()) await runTurn(native, { ...turn, message: (index === 0 ? `请先用 read_file 读取本轮指定 Skill ${config.skill}；后续复用，不加载其他同名 Skill。当前绑定范围已由程序提供。\n` : '') + turn.message }, index === 0 ? 'cold-skill' : 'warm-session')
  } catch (error) {
    const retainedEvents = sessionDir ? await jsonLines(join(sessionDir, 'trajectory/events.jsonl')) as unknown as MeasurementEvent[] : []
    const retainedCli = await jsonLines(cliLog)
    const retainedBackend = config.backendLog ? (await jsonLines(config.backendLog)).slice(sampleBackendStart) : null
    let retainedSession
    try { retainedSession = sessionDir ? JSON.parse(await readFile(join(sessionDir, 'session.json'), 'utf8')) : undefined }
    catch (readError) { if ((readError as NodeJS.ErrnoException).code !== 'ENOENT') throw readError }
    await writeFile(join(folder, 'failure.json'), JSON.stringify({ ...manifest, failed: true, error: error instanceof Error ? error.message : String(error), sampleElapsedMs: Date.now() - sampleStarted, actualProductModel: retainedSession?.meta?.model_id ?? null, actualRole: retainedSession?.meta?.agent_profile ?? null,
      allRetainedSessionMetrics: { ...traceMetrics(retainedEvents), ...(retainedSession ? sessionMessageMetrics(retainedSession.state.messages) : { modelFunctionCalls: null, toolOutputBytes: null, sessionContent: 'missing' }) }, allRetainedCliSubprocesses: retainedCli.length, cliErrors: retainedCli.filter(call => call.exitCode !== 0).length, cliStdoutBytes: retainedCli.reduce((sum, call) => sum + call.stdoutBytes, 0), cli: retainedCli,
      backendCalls: retainedBackend ?? 'missing', businessCalls: retainedBackend ? retainedBackend.filter(call => call.kind === 'business').length : null, backendPeerCalls: retainedBackend ? retainedBackend.filter(call => call.kind === 'peer').length : null }, null, 2), { mode: 0o600 }); throw error
  } finally { if (initialOpen) await initial.dispose(); if (readerOpen) await reader.close(); await native?.dispose() }
}

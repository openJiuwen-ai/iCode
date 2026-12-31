// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { measurementInvocation } from '../../../../business/tests/support/agent-efficiency/invocation.js'
import { installationPaths } from '../../../../business/domain/agent-adapter-icode/src/client/discovery.js'
import { bindSessionInvocation, readSessionInvocation } from '../../../../business/domain/agent-adapter-icode/src/client/session-invocation.js'
import { checkedWorkInvocationContext } from '@icode-teams/plugin-sdk/foundation/agent-runtime'
import { checkedBusinessInvocationContext } from '@icode-teams/plugin-sdk/foundation/agent-runtime/cli-scope'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { caseTest } from '../../../testing/flow-test.js'
import { approvedFixtureCommand, approvedPreparationTool, approvedMeasurementRequest } from '../../../testing/agent-efficiency/approval.js'
import { traceMetrics, estimatedTokens, sessionMessageMetrics } from '../../../testing/agent-efficiency/metrics.js'

caseTest('retained session accounting includes failed and repeated tools without exporting reasoning', { category: 'unit', reason: 'Verifies completed and interrupted benchmark content share identical tool/byte accounting, with private reasoning excluded.' }, () => {
  const messages = [
    { role: 'assistant', contents: [{ type: 'text_reasoning', text: 'private reasoning must not be exported' }, { type: 'function_call', name: 'zsh' }] },
    { role: 'tool', contents: [{ type: 'function_result', result: { status: 'unknown', error: 'lost response' } }] },
    { role: 'assistant', contents: [{ type: 'function_call', name: 'zsh' }] },
    { role: 'tool', contents: [{ type: 'function_result', result: 'original request unchanged' }] },
    { role: 'assistant', contents: [{ type: 'text', text: '原请求结果待核对。' }, { type: 'function_call', name: 'read_file' }] },
  ]
  const result = sessionMessageMetrics(messages)
  assert.equal(result.modelFunctionCalls, 3)
  assert.deepEqual(result.modelToolNames, ['zsh', 'zsh', 'read_file'])
  assert.equal(result.toolOutputBytes, Buffer.byteLength(JSON.stringify({ status: 'unknown', error: 'lost response' }) + 'original request unchanged'))
  assert.equal(result.assistant, '原请求结果待核对。')
  assert.equal(JSON.stringify(result).includes('private reasoning'), false)
  assert.equal(result.replyEstimatedTokens, estimatedTokens(result.assistant))
  const missing = sessionMessageMetrics([...messages, { role: 'tool', contents: [{ type: 'function_result' }] }])
  assert.equal(missing.missingToolResults, 1)
  assert.equal(missing.toolOutputBytes, null)
  assert.equal(missing.toolOutputEstimatedTokens, null)
})

caseTest('native efficiency accounting retains missing usage and counts every model exchange and tool operation', { category: 'unit', reason: 'Synthetic telemetry fixtures verify measurement arithmetic, including failures and omitted usage; no external model is called.' }, () => {
  const events = [
    { event_type: 'model.exchange.started' }, { event_type: 'model.exchange.finished', payload: { usage: { normalized: { input_total: 100, cache_read: 80, output_total: 10, reasoning: 3, output_visible: 7 } } } },
    { event_type: 'tool.operation.started' }, { event_type: 'tool.operation.started' },
    { event_type: 'model.exchange.started' }, { event_type: 'model.exchange.finished', payload: { usage: { normalized: { input_total: 200, cache_read: 170, output_total: 20, reasoning: 5, output_visible: 15 } } } },
  ]
  const metrics = traceMetrics(events)
  assert.equal(metrics.modelRequests, 2); assert.equal(metrics.modelToolOperations, 2)
  assert.deepEqual(metrics.providerUsage, { status: 'available', input_total: 300, cache_read: 250, output_total: 30, reasoning: 8, output_visible: 22, uncachedInput: 50 })
  const missing = traceMetrics([...events, { event_type: 'model.exchange.started' }, { event_type: 'model.exchange.finished' }])
  assert.equal(missing.exchangesWithoutUsage, 1); assert.equal(missing.providerUsage.status, 'missing'); assert.equal(missing.providerUsage.input_total, null); assert.equal(missing.providerUsage.uncachedInput, null); assert.equal(missing.modelRequests, 3)
  const unfinished = traceMetrics([...events, { event_type: 'model.exchange.started' }]); assert.equal(unfinished.providerUsage.status, 'missing'); assert.equal(unfinished.unfinishedModelRequests, 1); assert.equal(unfinished.providerUsage.input_total, null)
  assert.equal(traceMetrics([]).providerUsage.status, 'missing'); assert.equal(estimatedTokens('hello'), 1)
})

caseTest('both packaged Skill entry budgets remain within the shared specification', { category: 'unit', reason: 'Entry material uses a labelled character estimate and byte bound; token usage in model requests remains separate.' }, async () => {
  const spec = JSON.parse(await readFile(new URL('../../../testing/agent-efficiency/scenarios.json', import.meta.url), 'utf8'))
  for (const name of ['teams-collaboration', 'teams-configuration']) {
    const entry = await readFile(new URL(`../../../../.agents/skills/${name}/SKILL.md`, import.meta.url), 'utf8')
    assert.ok(Buffer.byteLength(entry) <= spec.entrypoints[name].maxBytes, name)
    assert.ok(estimatedTokens(entry) <= spec.entrypoints[name].estimatedTokens[1], `${name}: ${estimatedTokens(entry)} estimated tokens`)
  }
})

caseTest('native fixture approval admits one declared CLI path and rejects shell expansion, chaining and other instances', { category: 'unit', reason: 'A model benchmark may grant one authorized fixture command, never a shell program or arbitrary path based on a substring.' }, () => {
  assert.equal(approvedPreparationTool('read_fixed_context'), true)
  for (const title of ['echo read_fixed_context', 'read_fixed_context && env', 'shell', 'send_message']) assert.equal(approvedPreparationTool(title), false)
  const variables = { ICODE_TEAMS_CLI: '/temporary/bound-cli', ICODE_TEAMS_INVOCATION_CONTEXT: '{"scope":{"projectId":"fixture"}}' }, paths = [['business', 'collaboration', 'configuration', 'read']]
  assert.equal(approvedFixtureCommand('"$ICODE_TEAMS_CLI" business collaboration configuration read --kind task.configuration.effective --context "$ICODE_TEAMS_INVOCATION_CONTEXT" --input \'{}\' --json', variables, paths), true)
  for (const command of ['echo "$ICODE_TEAMS_CLI"', '"$ICODE_TEAMS_CLI" business collaboration configuration write --input \'{}\'', '"$ICODE_TEAMS_CLI" business collaboration configuration read; echo secret', '"$ICODE_TEAMS_CLI" business collaboration configuration read $(echo secret)', '"$ICODE_TEAMS_CLI" business collaboration configuration read --input "`env`"', 'other-cli business collaboration configuration read', '"$ICODE_TEAMS_CLI" business collaboration configuration read > file']) assert.equal(approvedFixtureCommand(command, variables, paths), false, command)
  const command = '"$ICODE_TEAMS_CLI" business collaboration configuration read --input \'{"query":"' + 'long'.repeat(100) + '"}\' --json'
  const request = { id: 'rpc-42', kind: 'approval' as const, title: command.slice(0, 30) + '…', toolCall: { id: 'tool-42', kind: 'execute', rawInput: { command } } }
  assert.equal(approvedMeasurementRequest(request, false, variables, paths), true)
  assert.equal(approvedMeasurementRequest({ ...request, toolCall: undefined, title: command }, false, variables, paths), false)
  assert.equal(approvedMeasurementRequest({ ...request, toolCall: { ...request.toolCall, rawInput: { command: command + '; env' } } }, false, variables, paths), false)
  assert.equal(approvedMeasurementRequest({ ...request, toolCall: { ...request.toolCall, kind: 'read' } }, false, variables, paths), false)
  const reader = { ...request, title: 'truncated display…', toolCall: { id: 'reader-42', kind: 'other', name: 'read_fixed_context', rawInput: { operation: 'bind' } } }
  assert.equal(approvedMeasurementRequest(reader, true, variables, paths), true)
  assert.equal(approvedMeasurementRequest({ ...reader, toolCall: { ...reader.toolCall, name: undefined } }, true, variables, paths), false)
})

caseTest('native fixture approval folds only safe command continuations and preserves quoted multiline arguments', { category: 'unit', reason: 'Full raw commands may contain a single continued CLI invocation, while unquoted newlines, comment tricks and injected shell syntax must remain refused.' }, () => {
  const variables = { ICODE_TEAMS_CLI: '/temporary/bound-cli', ICODE_TEAMS_INVOCATION_CONTEXT: '{"scope":{"projectId":"fixture"}}' }, paths = [['business', 'collaboration', 'task', 'write']]
  const prefix = '"$ICODE_TEAMS_CLI" business collaboration task write'
  const continued = prefix + ' \\\n --kind task.create \\\n --input \'{\n "title": "One",\n "goal": "fixed"\n}\' \\\n --context "$ICODE_TEAMS_INVOCATION_CONTEXT" --json'
  for (const command of [continued, '"$ICODE_TEAMS_\\\nCLI" business collabo\\\nration task write --json', '$ICODE_TEAMS_CLI business collaboration task write \\\n --json', prefix + ' --input "line one\nline two" --json', prefix + " --input 'line one\\\nline two' --json", prefix + " --input 'literal\n; other-cli' --json"]) assert.equal(approvedFixtureCommand(command, variables, paths), true, JSON.stringify(command))
  for (const suffix of ['\nother-cli', '\n', '\r\nother-cli', ' \\\r\n --json', ' \\\n; other-cli', ' \\\n&& other-cli', ' \\\n| other-cli', ' \\\n> stolen', ' \\\n$(other-cli)', ' \\\n`other-cli`', ' \\\n--input "$(other-\\\ncli)"', ' # "\nother-cli\n"', ' # \\\nother-cli', ' --input "ok"\nother-cli', " --input 'unterminated\n", ' --json\\\n; other-cli', ' --input "$HOME"', ' --context $ICODE_TEAMS_INVOCATION_CONTEXT', ' --bad_flag yes', ' --input "bad\rvalue"']) assert.equal(approvedFixtureCommand(prefix + suffix, variables, paths), false, JSON.stringify(suffix))
  assert.equal(approvedFixtureCommand('"$ICODE_TEAMS_CLI" business collaboration configuration write \\\n --json', variables, paths), false)
  assert.equal(approvedFixtureCommand('other-cli business collaboration task write \\\n --json', variables, paths), false)
  const request = { id: 'rpc-multiline', kind: 'approval' as const, title: prefix + ' \\', toolCall: { id: 'tool-multiline', kind: 'execute', rawInput: { command: continued } } }
  assert.equal(approvedMeasurementRequest(request, false, variables, paths), true)
  assert.equal(approvedMeasurementRequest({ ...request, toolCall: { ...request.toolCall, rawInput: { command: continued + '\nother-cli' } } }, false, variables, paths), false)
})

caseTest('native efficiency binding uses the real original-session contract and four exact environment fields', { category: 'unit', reason: 'Persists and reads back the production native binding without starting iCode or a paid model; invalid bootstrap shapes cannot reach model measurement.' }, async t => {
  const root = await mkdtemp(join(tmpdir(), 'efficiency-invocation-')); t.after(() => rm(root, { recursive: true, force: true }))
  const basis = checkedWorkInvocationContext({ contractVersion: 1, componentId: 'team-collaboration', scope: { projectId: 'fixture' }, authority: { subject: 'owner', serviceBindingId: 'sha256:' + 'a'.repeat(64) }, source: { sessionId: 'old-fixture', cwd: '/fixture', owner: { adapterId: 'chrys', instanceId: '/fixture/icode', environment: 'local' } }, locator: { requestId: 'fixed-query', componentId: 'team-collaboration' } })
  const installation = { entry: '/selected/icode', target: '/selected/icode', method: 'external' as const, version: '0.29.2', owner: 'fixture', environment: {}, paths: installationPaths('/selected/config', join(root, 'native')) }, native = { sessionId: 'actual-measurement', cwd: root }
  const invocation = measurementInvocation(basis, { ...native, entry: installation.entry, cli: join(root, 'teams-cli') })
  assert.equal(Object.keys(invocation).length, 4); assert.equal(Object.hasOwn(invocation, 'CHRYS_SESSION_ROOT_DIR'), false)
  await bindSessionInvocation(root, installation, native, invocation)
  assert.deepEqual(await readSessionInvocation(root, installation, native), invocation)
  const context = checkedWorkInvocationContext(invocation.ICODE_TEAMS_INVOCATION_CONTEXT); assert.equal(context.source.sessionId, native.sessionId); assert.equal(context.source.owner.instanceId, installation.entry); assert.deepEqual(context.scope, basis.scope); assert.deepEqual(context.locator, basis.locator)
  const configuration = checkedBusinessInvocationContext({ ...basis, scope: { kind: 'configuration', configurationId: 'original-configuration' } })
  const configurationNative = { ...native, sessionId: 'configuration-measurement' }, bound = measurementInvocation(configuration, { ...configurationNative, entry: installation.entry, cli: join(root, 'teams-cli') })
  assert.equal(Object.keys(bound).length, 4); assert.equal(bound.ICODE_TEAMS_WORK_CONTEXT, ''); assert.equal(bound.ICODE_TEAMS_CONTEXT_PACKAGE, JSON.stringify(configuration.locator))
  await bindSessionInvocation(root, installation, configurationNative, bound)
  assert.deepEqual(await readSessionInvocation(root, installation, configurationNative), bound)
  assert.deepEqual(checkedBusinessInvocationContext(bound.ICODE_TEAMS_INVOCATION_CONTEXT).scope, configuration.scope)
})

// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { caseTest, checkpoint as assert } from '../../../../engineering/testing/flow-test.js'
import { observedTestContext } from '../../../../engineering/testing/observed-operation-flow.js'
import { createContractSchemaValidator, createPluginCliHarness } from '../../../../engineering/testing/plugin-cli-harness.js'
import { checkedCliContributions } from '../../../../framework/shared/plugin-validation/cli-contribution.js'
import { SharedSessionError } from '@icode-teams/internal-session-ui/session-sharing'
import { AttributionBlocked } from '../../../domain/code-attribution/src/client/attribution.js'
import {
  codeAttributionCliContributions,
  createCodeAttributionCliOperationCache,
  executeCodeAttributionCli,
  isCodeAttributionCliInput,
  mapCodeAttributionCliError,
} from '../../../domain/code-attribution/src/client/cli.js'
import type { CodeAttributionService } from '../../../domain/code-attribution/src/client/index.js'
import { packCodeAttribution } from '../../../domain/code-attribution/src/client/pack.js'
import { TransportError } from '@icode-teams/internal-data-tools/call-channel'
import {
  createDataPlatformCliOperationCache,
  dataPlatformCliContributions,
  executeDataPlatformCli,
  isDataPlatformCliInput,
  mapDataPlatformCliError,
} from '../../../domain/data-platform/src/client/cli.js'
import type { DataPlatformService } from '../../../domain/data-platform/src/client/index.js'
import { packDataPlatform } from '../../../domain/data-platform/src/client/pack.js'
import {
  createSessionManagementCliOperationCache,
  executeSessionManagementCli,
  isSessionManagementCliInput,
  mapSessionManagementCliError,
  sessionManagementCliContributions,
} from '../../../domain/session-management/src/client/cli.js'
import type { SessionManagementClientService } from '../../../domain/session-management/src/client/index.js'
import { packSessionManagement } from '../../../domain/session-management/src/client/pack.js'

const SAMPLE_SESSION_ID = 'aaaaaaaa-1111-2222-3333-444444444444'
const SAMPLE_SHA = '0123456789abcdef0123456789abcdef01234567'

caseTest('data-platform, session-management, and code-attribution CLI contributions pass framework validation, schema compilation, examples, and pack manifest wiring', {
  category: 'unit',
  reason: 'Verifies data-platform (27), session-management (14), and code-attribution (16) CLI declarations satisfy cli-contribution contracts, AJV input/output schemas, example validity, and client bundle manifest registration without PostgreSQL.',
}, async test => {
  const checked = checkedCliContributions(dataPlatformCliContributions)
  assert.equal(checked.length, dataPlatformCliContributions.length)
  assert.equal(checked.length, 27)
  assert.ok(checked.length <= 64)
  for (const item of checked) {
    assert.ok(Buffer.byteLength(JSON.stringify(item.documentation)) <= 128 * 1024, `${item.id} documentation exceeds 128 KiB`)
  }
  assert.equal(checked.find(item => item.id === 'sessions-hooks-repair')?.requiresRevision, true)
  assert.equal(checked.find(item => item.id === 'sessions-hooks-forget')?.requiresRevision, true)

  const validator = createContractSchemaValidator(dataPlatformCliContributions)
  const seenActions = new Set<string>()
  const seenPaths = new Set<string>()
  for (const item of checked) {
    assert.equal(item.definition.path[0], 'sessions', `${item.id} must be rooted under business sessions`)
    assert.equal(item.id.startsWith('sessions-project-'), false, `data-platform must not own project session CLI ${item.id}`)
    assert.equal(item.action.startsWith('project-session.'), false, `data-platform must not own project-session action ${item.action}`)
    assert.equal(seenActions.has(item.action), false, `duplicate CLI action ${item.action}`)
    seenActions.add(item.action)
    const pathKey = item.definition.path.join(' ')
    assert.equal(seenPaths.has(pathKey), false, `duplicate CLI path ${pathKey}`)
    seenPaths.add(pathKey)
    assert.ok(item.documentation, `${item.id} must provide complete documentation`)
    assert.ok(item.documentation.examples.length >= 1, `${item.id} must provide at least one example`)
    for (const example of item.documentation.examples) {
      validator.validateInput(item.action, example.values)
    }
    if (item.effect === 'write') {
      assert.ok(
        item.definition.options?.some(option => option.name === 'operation-id' && option.required),
        `write command ${item.id} must require --operation-id`,
      )
    }
  }

  for (const requiredPath of [
    'sessions status',
    'sessions local list',
    'sessions sync',
    'sessions capture',
  ]) {
    assert.equal(seenPaths.has(requiredPath), true, `missing required CLI path: ${requiredPath}`)
  }

  assert.equal(isDataPlatformCliInput({ action: 'status', values: {} }), true)
  assert.equal(isDataPlatformCliInput({ action: 'status' }), false)
  assert.equal(isDataPlatformCliInput({ action: 'project-session.list', values: {} }), false)
  assert.equal(isDataPlatformCliInput({ action: 'attribution.list', values: {} }), false)
  assert.equal(isDataPlatformCliInput({ action: 'unknown.action', values: {} }), false)

  const root = await mkdtemp(join(tmpdir(), 'dp-cli-pack-'))
  test.after(() => rm(root, { recursive: true, force: true }))
  const artifact = await packDataPlatform('1.2.3-test', join(root, 'data-platform.json'))
  assert.equal(artifact.manifest.cliCommands?.length, dataPlatformCliContributions.length)
  assert.equal(checkedCliContributions(artifact.manifest.cliCommands).length, dataPlatformCliContributions.length)

  const checkedSessionMgmt = checkedCliContributions(sessionManagementCliContributions)
  assert.equal(checkedSessionMgmt.length, sessionManagementCliContributions.length)
  assert.equal(checkedSessionMgmt.length, 14)
  assert.ok(checkedSessionMgmt.length <= 64)
  const smValidator = createContractSchemaValidator(sessionManagementCliContributions)
  const smActions = new Set<string>()
  const smPaths = new Set<string>()
  for (const item of checkedSessionMgmt) {
    assert.ok(Buffer.byteLength(JSON.stringify(item.documentation)) <= 128 * 1024, `${item.id} documentation exceeds 128 KiB`)
    assert.equal(item.id.startsWith('sessions-project-'), true, `${item.id} must be a sessions-project-* command`)
    assert.equal(item.definition.path[0], 'sessions', `${item.id} must be rooted under business sessions`)
    assert.equal(item.definition.path[1], 'project', `${item.id} must be rooted under sessions project`)
    assert.equal(smActions.has(item.action), false, `duplicate CLI action ${item.action}`)
    smActions.add(item.action)
    const pathKey = item.definition.path.join(' ')
    assert.equal(smPaths.has(pathKey), false, `duplicate CLI path ${pathKey}`)
    smPaths.add(pathKey)
    assert.equal(seenPaths.has(pathKey), false, `CLI path collision with data-platform: ${pathKey}`)
    assert.ok(item.documentation, `${item.id} must provide complete documentation`)
    assert.ok(item.documentation.examples.length >= 1, `${item.id} must provide at least one example`)
    for (const example of item.documentation.examples) {
      smValidator.validateInput(item.action, example.values)
    }
    if (item.effect === 'write') {
      assert.ok(
        item.definition.options?.some(option => option.name === 'operation-id' && option.required),
        `write command ${item.id} must require --operation-id`,
      )
    }
  }
  for (const requiredPath of [
    'sessions project list',
    'sessions project get',
    'sessions project assignment',
    'sessions project claim',
    'sessions project versions',
    'sessions project lineage',
    'sessions project references',
    'sessions project revoke',
    'sessions project read',
    'sessions project options',
    'sessions project fork-prepare',
    'sessions project fork-get',
    'sessions project fork-load',
    'sessions project fork-open',
  ]) {
    assert.equal(smPaths.has(requiredPath), true, `missing required session-management CLI path: ${requiredPath}`)
  }
  assert.equal(isSessionManagementCliInput({ action: 'project-session.list', values: {} }), true)
  assert.equal(isSessionManagementCliInput({ action: 'project-session.list' }), false)
  assert.equal(isSessionManagementCliInput({ action: 'status', values: {} }), false)
  assert.equal(isSessionManagementCliInput({ action: 'unknown.action', values: {} }), false)

  const smArtifact = await packSessionManagement('1.2.3-test', join(root, 'session-management.json'))
  assert.equal(smArtifact.manifest.cliCommands?.length, sessionManagementCliContributions.length)
  assert.equal(checkedCliContributions(smArtifact.manifest.cliCommands).length, sessionManagementCliContributions.length)

  const checkedAttribution = checkedCliContributions(codeAttributionCliContributions)
  assert.equal(checkedAttribution.length, codeAttributionCliContributions.length)
  assert.equal(checkedAttribution.length, 20)
  assert.ok(checkedAttribution.length <= 64)
  const attrValidator = createContractSchemaValidator(codeAttributionCliContributions)
  const attrActions = new Set<string>()
  const attrPaths = new Set<string>()
  for (const item of checkedAttribution) {
    assert.ok(Buffer.byteLength(JSON.stringify(item.documentation)) <= 128 * 1024, `${item.id} documentation exceeds 128 KiB`)
    assert.equal(item.definition.path[0], 'attribution', `${item.id} must be rooted under business attribution`)
    assert.equal(attrActions.has(item.action), false, `duplicate CLI action ${item.action}`)
    attrActions.add(item.action)
    const pathKey = item.definition.path.join(' ')
    assert.equal(attrPaths.has(pathKey), false, `duplicate CLI path ${pathKey}`)
    attrPaths.add(pathKey)
    assert.ok(item.documentation, `${item.id} must provide complete documentation`)
    assert.ok(item.documentation.examples.length >= 1, `${item.id} must provide at least one example`)
    for (const example of item.documentation.examples) {
      attrValidator.validateInput(item.action, example.values)
    }
    if (item.effect === 'write') {
      assert.ok(
        item.definition.options?.some(option => option.name === 'operation-id' && option.required),
        `write command ${item.id} must require --operation-id`,
      )
    }
  }
  for (const requiredPath of [
    'attribution status',
    'attribution config get',
    'attribution config set',
    'attribution list',
    'attribution get',
    'attribution refresh',
    'attribution locate',
    'attribution diff',
    'attribution commit',
    'attribution associate',
    'attribution calibrate',
    'attribution adoptions',
    'attribution git-ai inspect',
    'attribution git-ai install',
    'attribution git-ai hooks install',
    'attribution git-ai hooks remove',
    'attribution hooks inspect',
    'attribution hooks install',
    'attribution hooks remove',
    'attribution hooks executions',
  ]) {
    assert.equal(attrPaths.has(requiredPath), true, `missing required code-attribution CLI path: ${requiredPath}`)
  }
  assert.equal(isCodeAttributionCliInput({ action: 'attribution.list', values: {} }), true)
  assert.equal(isCodeAttributionCliInput({ action: 'status' }), false)
  assert.equal(isCodeAttributionCliInput({ action: 'unknown.action', values: {} }), false)

  const attrArtifact = await packCodeAttribution('1.2.3-test', join(root, 'code-attribution.json'))
  assert.equal(attrArtifact.manifest.cliCommands?.length, codeAttributionCliContributions.length)
  assert.equal(checkedCliContributions(attrArtifact.manifest.cliCommands).length, codeAttributionCliContributions.length)
})

caseTest('sync management, local sessions, queue, settings, and capture CLI commands validate inputs, support --input-file, and enforce sync operation-id idempotency', {
  category: 'unit',
  reason: 'Verifies CLI routing, filtering, --input-file loading, --operation-id replay/conflict checks, and strict argument rejection for local sync and capture commands.',
}, async test => {
  const root = await mkdtemp(join(tmpdir(), 'dp-cli-sync-'))
  test.after(() => rm(root, { recursive: true, force: true }))
  const localFilterFile = join(root, 'local-filter.json')
  await writeFile(localFilterFile, JSON.stringify({
    limit: 25,
    after: { updatedMs: 1_700_000_000_000, directory: 'aaaaaaaa' },
    query: 'alpha',
    syncState: 'out-of-sync',
  }))
  const captureInputFile = join(root, 'capture.json')
  await writeFile(captureInputFile, JSON.stringify({
    scope: { kind: 'personal-session', sessionSpaceId: 'space-1' },
    bindingId: 'bind-1',
    scopeRevision: 2,
    nativeOwner: { adapterId: 'chrys', instanceId: '/opt/icode', environment: 'local' },
    sessionId: SAMPLE_SESSION_ID,
    workspaceId: 'ws-1',
    refresh: true,
    operationId: 'cap-file-1',
  }))

  const calls: Array<Record<string, unknown>> = []
  let syncRunCount = 0
  let blockNextSync = false
  const operations = createDataPlatformCliOperationCache()

  const harness = createPluginCliHarness({
    componentId: 'data-platform',
    componentVersion: '1.2.3',
    contributions: dataPlatformCliContributions,
    validateSchemas: true,
    execute: ({ action, values }) => executeDataPlatformCli({ action, values }, {
      operations,
      async call(request) {
        calls.push(request)
        switch (request.action) {
          case 'status':
            return {
              componentId: 'data-platform', version: '1.2.3', capture: 'ready', auth: 'ready', server: 'ready',
              drain: 'scheduled', storage: 'ok', lock: 'unsupported',
              consent: { enabled: true, bindingState: 'bound' },
              queue: { prepared: 2, sending: 0, acknowledged: 10, failed: 1, conflict: 0, dropped: 0, pendingBytes: 512 },
              sync: { running: false, pendingSessions: 2 },
            }
          case 'local.sessions':
            return {
              sessionsRoot: '/home/dev/.chrys/sessions',
              rootSource: 'configured',
              probed: ['/home/dev/.chrys/sessions'],
              sessions: [
                {
                  sessionId: SAMPLE_SESSION_ID, directory: 'aaaaaaaa', startedAt: '2026-11-26T00:00:00Z',
                  startedAtSource: 'meta', updatedAt: '2026-11-26T01:00:00Z', updatedAtSource: 'meta',
                  fileModifiedAt: '2026-11-26T01:00:00Z', turns: 4, messages: 10, totalTokens: 1200,
                  sizeBytes: 4096, contentHash: 'a'.repeat(64), excerpt: 'Alpha migration task',
                  excerptSource: 'title', sync: 'out-of-sync',
                },
                {
                  sessionId: 'bbbbbbbb-1111-2222-3333-444444444444', directory: 'bbbbbbbb', startedAt: '2026-11-25T00:00:00Z',
                  startedAtSource: 'meta', updatedAt: '2026-11-25T01:00:00Z', updatedAtSource: 'meta',
                  fileModifiedAt: '2026-11-25T01:00:00Z', turns: 2, messages: 4, totalTokens: 300,
                  sizeBytes: 1024, contentHash: 'b'.repeat(64), excerpt: 'Beta synced task',
                  excerptSource: 'title', sync: 'in-sync',
                },
              ],
              failures: [], complete: true, progress: { delivered: 2, total: 2 },
              scannedAt: '2026-11-26T02:00:00Z', verification: { state: 'ready' },
            }
          case 'local.sync':
            syncRunCount += 1
            if (blockNextSync) {
              blockNextSync = false
              return { outcome: 'blocked', attempted: [], synced: [], missing: [], failed: [], remaining: 0, pendingUnits: 1, blockedBy: 'consent', lastError: 'consent disabled' }
            }
            return { outcome: 'uploaded', attempted: request.sessionIds ?? [], synced: request.sessionIds ?? [], missing: [], failed: [], remaining: 0, pendingUnits: 0 }
          case 'sync.trigger':
            return { outcome: 'synced', uploaded: 1, pending: 0, running: false }
          case 'flush':
            return { outcome: 'uploaded', uploaded: 3, pending: 0, budgetMs: request.budgetMs ?? 15000 }
          case 'shared-session.capture':
            return { outcome: 'captured', id: 'job-1', streamId: 'stream-1', sourceRevision: 1, checkpoint: 'cp-1' }
          case 'queue.list':
            return { items: [], counts: { prepared: 0, sending: 0, acknowledged: 1, failed: 0, conflict: 0, dropped: 0, pendingBytes: 0 }, limit: 20, lock: 'unsupported' }
          case 'consent.set':
            return { consent: { enabled: request.enabled, bindingState: 'bound' }, hooks: { outcome: request.enabled ? 'registered' : 'removed' } }
          case 'collection.configure':
            return { collection: { sessionsRoot: request.sessionsRoot ?? undefined }, repositories: [] }
          case 'hooks.inspect':
            return { state: 'healthy', icodeBound: true, entries: [], repositories: [] }
          default:
            return { ok: true, action: request.action }
        }
      },
    }),
  })

  const statusJson = await harness.run<{ status: string; value: { auth: string; server: string } }>(['sessions', 'status', '--json'])
  assert.equal(statusJson.exitCode, 0)
  assert.equal(statusJson.parsed?.status, 'ok')
  assert.equal(statusJson.parsed?.value.auth, 'ready')

  const statusHuman = await harness.run(['sessions', 'status'])
  assert.equal(statusHuman.exitCode, 0)
  assert.match(statusHuman.stdout, /componentId: data-platform/)
  assert.match(statusHuman.stdout, /consent\.enabled: true/)

  const localListed = await harness.run<{ status: string; value: { sessions: Array<{ sessionId: string }> } }>([
    'sessions', 'local', 'list', '--input-file', localFilterFile, '--json',
  ])
  assert.equal(localListed.exitCode, 0)
  assert.deepEqual(localListed.parsed?.value.sessions.map(s => s.sessionId), [SAMPLE_SESSION_ID])
  assert.deepEqual(calls.at(-1), {
    action: 'local.sessions',
    limit: 25,
    after: { updatedMs: 1_700_000_000_000, directory: 'aaaaaaaa' },
  })

  const unpairedCursor = await harness.run<{ status: string; error: { code: string } }>([
    'sessions', 'local', 'list', '--after-updated-ms', '100', '--json',
  ])
  assert.equal(unpairedCursor.exitCode, 1)
  assert.equal(unpairedCursor.parsed?.error.code, 'invalid-input')

  const refreshWithCursor = await harness.run<{ status: string; error: { code: string } }>([
    'sessions', 'local', 'list', '--refresh', '--after-updated-ms', '100', '--after-directory', 'aaaaaaaa', '--json',
  ])
  assert.equal(refreshWithCursor.exitCode, 1)
  assert.equal(refreshWithCursor.parsed?.error.code, 'invalid-input')

  const firstSync = await harness.run<{ status: string; value: { operationId: string; outcome: string } }>([
    'sessions', 'sync', '--operation-id', 'sync-op-1', '--session-id', SAMPLE_SESSION_ID, '--json',
  ])
  assert.equal(firstSync.exitCode, 0)
  assert.equal(firstSync.parsed?.value.operationId, 'sync-op-1')
  assert.equal(syncRunCount, 1)

  const replaySync = await harness.run<{ status: string; value: { operationId: string; outcome: string } }>([
    'sessions', 'sync', '--operation-id', 'sync-op-1', '--session-id', SAMPLE_SESSION_ID, '--json',
  ])
  assert.equal(replaySync.exitCode, 0)
  assert.deepEqual(replaySync.parsed, firstSync.parsed)
  assert.equal(syncRunCount, 1, 'identical operation-id replay must return cached receipt without re-running')

  const conflictingSync = await harness.run<{ status: string; error: { code: string } }>([
    'sessions', 'sync', '--operation-id', 'sync-op-1', '--session-id', 'bbbbbbbb-1111-2222-3333-444444444444', '--json',
  ])
  assert.equal(conflictingSync.exitCode, 1)
  assert.equal(conflictingSync.parsed?.error.code, 'revision-conflict')

  blockNextSync = true
  const blockedSync = await harness.run<{ status: string; value: { outcome: string } }>([
    'sessions', 'sync', '--operation-id', 'sync-op-2', '--session-id', SAMPLE_SESSION_ID, '--json',
  ])
  assert.equal(blockedSync.exitCode, 0)
  assert.equal(blockedSync.parsed?.value.outcome, 'blocked')
  const retriedSync = await harness.run<{ status: string; value: { outcome: string } }>([
    'sessions', 'sync', '--operation-id', 'sync-op-2', '--session-id', SAMPLE_SESSION_ID, '--json',
  ])
  assert.equal(retriedSync.exitCode, 0)
  assert.equal(retriedSync.parsed?.value.outcome, 'uploaded')

  const triggerRes = await harness.run(['sessions', 'sync', '--operation-id', 'trig-1', '--mode', 'trigger', '--session-id', SAMPLE_SESSION_ID, '--json'])
  assert.equal(triggerRes.exitCode, 0)
  assert.deepEqual(calls.at(-1), { action: 'sync.trigger', source: 'manual', sessionId: SAMPLE_SESSION_ID })

  const flushRes = await harness.run(['sessions', 'sync', '--operation-id', 'flush-1', '--mode', 'flush', '--budget-ms', '5000', '--json'])
  assert.equal(flushRes.exitCode, 0)
  assert.deepEqual(calls.at(-1), { action: 'flush', budgetMs: 5000 })

  const badFlush = await harness.run<{ status: string; error: { code: string } }>([
    'sessions', 'sync', '--operation-id', 'flush-bad', '--mode', 'flush', '--session-id', SAMPLE_SESSION_ID, '--json',
  ])
  assert.equal(badFlush.exitCode, 1)
  assert.equal(badFlush.parsed?.error.code, 'invalid-input')

  const captured = await harness.run<{ status: string; value: { outcome: string; streamId: string } }>([
    'sessions', 'capture', '--operation-id', 'cap-file-1', '--input-file', captureInputFile, '--json',
  ])
  assert.equal(captured.exitCode, 0)
  assert.equal(captured.parsed?.value.outcome, 'captured')
  assert.equal(calls.at(-1)?.action, 'shared-session.capture')
  assert.equal(calls.at(-1)?.operationId, 'cap-file-1')

  const capMismatch = await harness.run<{ status: string; error: { code: string } }>([
    'sessions', 'capture', '--operation-id', 'cap-other', '--input-file', captureInputFile, '--json',
  ])
  assert.equal(capMismatch.exitCode, 1)
  assert.equal(capMismatch.parsed?.error.code, 'invalid-input')

  const consentRes = await harness.run(['sessions', 'consent', 'set', '--operation-id', 'con-1', '--enabled=false', '--json'])
  assert.equal(consentRes.exitCode, 0)
  assert.deepEqual(calls.at(-1), { action: 'consent.set', enabled: false })

  const badCfg = await harness.run<{ status: string; error: { code: string } }>([
    'sessions', 'collection', 'configure', '--operation-id', 'cfg-bad', '--sessions-root', '/tmp/s', '--clear-sessions-root', '--json',
  ])
  assert.equal(badCfg.exitCode, 1)
  assert.equal(badCfg.parsed?.error.code, 'invalid-input')
})

caseTest('project shared session full lifecycle CLI commands cover list, get, claim, versions, lineage, references, revoke, read, options, and fork', {
  category: 'unit',
  reason: 'Verifies all project shared-session CLI commands, pagination modes (offset vs 1-based page), dual claim modes (local assign vs stream claim), lineage directions, and revoke protection payloads.',
}, async test => {
  const root = await mkdtemp(join(tmpdir(), 'dp-cli-proj-'))
  test.after(() => rm(root, { recursive: true, force: true }))
  const forkFile = join(root, 'fork-prepare.json')
  await writeFile(forkFile, JSON.stringify({
    projectId: 'proj-1',
    sessionId: 'ps-1',
    snapshotId: 'snap-2',
    owner: { adapterId: 'chrys', instanceId: '/opt/icode', environment: 'local' },
    directory: { bindingId: 'default', expectedRevision: 3 },
    configuration: { role: 'agent', model: 'deepseek' },
  }))

  const calls: Array<Record<string, unknown>> = []
  const streamClaims: Array<{ projectId: string; streamId: string }> = []
  let hasReadySnapshot = true
  let revocable = false

  const sampleEntry = () => ({
    sessionId: 'ps-1',
    scope: { kind: 'project-session', projectId: 'proj-1' },
    bindingId: 'ps-1',
    scopeRevision: 1,
    streamId: 'stream-1',
    ownerId: 'alice',
    selection: 'entire-session',
    identity: { adapterId: 'agent-adapter-chrys', instanceId: 'dev-1', nativeSessionId: SAMPLE_SESSION_ID, workspaceId: 'ws-1' },
    title: 'Architecture Review',
    claimedAt: '2026-11-26T00:00:00Z',
    ...(hasReadySnapshot ? {
      syncedAt: '2026-11-26T01:00:00Z',
      latestReadySnapshotRef: {
        provider: 'data-platform-server', snapshotId: 'snap-2', bindingId: 'ps-1', scopeRevision: 1,
        streamId: 'stream-1', sourceRevision: 2,
        root: { kind: 'page', sha256: 'a'.repeat(64), sizeBytes: 128 },
        descriptor: { mode: 'full-stream', format: 'icode-session-json/v1', checkpoint: 'cp-2', branchId: 'cp-2', selection: 'entire-session', complete: true },
      },
    } : {}),
  })

  const operations = createSessionManagementCliOperationCache()
  const harness = createPluginCliHarness({
    componentId: 'session-management',
    componentVersion: '1.2.3',
    contributions: sessionManagementCliContributions,
    validateSchemas: true,
    execute: ({ action, values }) => executeSessionManagementCli({ action, values }, {
      operations,
      async claimProjectStream(projectId, streamId) {
        streamClaims.push({ projectId, streamId })
        return { sessionId: 'ps-claimed', projectId, scope: { kind: 'project-session', projectId }, bindingId: 'ps-claimed', scopeRevision: 1, streamId }
      },
      async call(request) {
        calls.push(request)
        switch (request.action) {
          case 'project-session.list':
            return { sessions: [sampleEntry()], next: 'ps-1' }
          case 'project-session.get':
            return sampleEntry()
          case 'project-session.assignment.get':
            return { scope: { kind: 'project-session', projectId: 'proj-1' }, bindingId: 'ps-1', scopeRevision: 1 }
          case 'project-session.assign':
            return { scope: { kind: 'project-session', projectId: request.projectId }, bindingId: 'ps-assigned', scopeRevision: 1 }
          case 'project-session.versions.list':
            return { versions: [{ snapshotRef: { snapshotId: 'snap-2', sourceRevision: 2 }, syncedAt: '2026-11-26T01:00:00Z' }], next: 2 }
          case 'shared-session.lineage.origin.get':
            return { child: request.child, parent: { sessionId: 'ps-parent', snapshotId: 'snap-0', streamId: 'stream-0', sourceRevision: 1 }, origin: 'import', recordedAt: '2026-11-25T00:00:00Z' }
          case 'project-session.children.get':
            return { children: [{ nodeId: 'n-1', adapterId: 'agent-adapter-chrys', instanceId: 'dev-2', nativeSessionId: 'child-1', sessionId: 'ps-child', parentSourceRevision: 2, requestId: 'req-1', origin: 'import', recordedAt: '2026-11-26T02:00:00Z' }], next: 'der-1' }
          case 'project-session.references.get':
            return { sessionId: 'ps-1', title: 'Architecture Review', revocable, references: revocable ? [] : [{ kind: 'task-link', label: 'Task #12', contributorId: 'bob', references: [] }] }
          case 'project-session.revoke':
            return revocable
              ? { revoked: true, revokedAt: '2026-11-26T03:00:00Z', references: { sessionId: 'ps-1', references: [], revocable: true } }
              : { revoked: false, references: { sessionId: 'ps-1', references: [{ kind: 'task-link', label: 'Task #12', contributorId: 'bob', references: [] }], revocable: false } }
          case 'project-session.read':
            return {
              state: 'ready',
              messages: [{ role: 'user', content: 'Review the CLI design', compressed: false }],
              total: 60,
              next: Number(request.offset) + 1,
            }
          case 'project-session.options':
            return { instances: [], bindings: [], selection: { bindingId: null }, sources: [{ sessionId: SAMPLE_SESSION_ID, title: 'Local', workspaceId: 'default', owner: { adapterId: 'chrys', instanceId: '/opt/icode', environment: 'local' } }] }
          case 'project-session.fork.prepare':
          case 'project-session.fork.get':
          case 'project-session.fork.load':
          case 'project-session.fork.open':
            return { requestId: request.requestId, projectId: request.projectId, stage: 'prepared', historyLoaded: false }
          default:
            throw new Error(`unexpected action ${String(request.action)}`)
        }
      },
    }),
  })

  const listed = await harness.run(['sessions', 'project', 'list', '--project', 'proj-1', '--limit', '10'])
  assert.equal(listed.exitCode, 0)
  assert.match(listed.stdout, /Architecture Review/)

  const got = await harness.run<{ status: string; value: { sessionId: string; title: string } }>([
    'sessions', 'project', 'get', '--project', 'proj-1', '--session-id', 'ps-1', '--fields', 'sessionId,title', '--json',
  ])
  assert.equal(got.exitCode, 0)
  assert.deepEqual(got.parsed?.value, { sessionId: 'ps-1', title: 'Architecture Review' })

  const claimLocal = await harness.run<{ status: string; value: { bindingId: string } }>([
    'sessions', 'project', 'claim', '--operation-id', 'claim-1', '--project', 'proj-1', '--session-id', SAMPLE_SESSION_ID, '--instance-id', '/opt/icode', '--json',
  ])
  assert.equal(claimLocal.exitCode, 0)
  assert.equal(claimLocal.parsed?.value.bindingId, 'ps-assigned')
  assert.deepEqual(calls.at(-1), {
    action: 'project-session.assign',
    projectId: 'proj-1',
    sessionId: SAMPLE_SESSION_ID,
    nativeOwner: { adapterId: 'chrys', instanceId: '/opt/icode', environment: 'local' },
  })

  const claimStream = await harness.run<{ status: string; value: { sessionId: string } }>([
    'sessions', 'project', 'claim', '--operation-id', 'claim-2', '--project', 'proj-1', '--stream-id', 'stream-9', '--json',
  ])
  assert.equal(claimStream.exitCode, 0)
  assert.equal(claimStream.parsed?.value.sessionId, 'ps-claimed')
  assert.deepEqual(streamClaims, [{ projectId: 'proj-1', streamId: 'stream-9' }])

  const badClaim = await harness.run<{ status: string; error: { code: string } }>([
    'sessions', 'project', 'claim', '--operation-id', 'claim-3', '--project', 'proj-1', '--stream-id', 'stream-9', '--session-id', SAMPLE_SESSION_ID, '--json',
  ])
  assert.equal(badClaim.exitCode, 1)
  assert.equal(badClaim.parsed?.error.code, 'invalid-input')

  const versions = await harness.run(['sessions', 'project', 'versions', '--project', 'proj-1', '--session-id', 'ps-1', '--before', '5', '--limit', '10', '--json'])
  assert.equal(versions.exitCode, 0)
  assert.deepEqual(calls.at(-1), { action: 'project-session.versions.list', projectId: 'proj-1', sessionId: 'ps-1', limit: 10, before: 5 })

  const lineageBoth = await harness.run<{ status: string; value: { origin: { parent: { sessionId: string } }; children: unknown[]; next: string } }>([
    'sessions', 'project', 'lineage', '--project', 'proj-1', '--session-id', 'ps-1', '--json',
  ])
  assert.equal(lineageBoth.exitCode, 0)
  assert.equal(lineageBoth.parsed?.value.origin.parent.sessionId, 'ps-parent')
  assert.equal(lineageBoth.parsed?.value.children.length, 1)
  assert.equal(lineageBoth.parsed?.value.next, 'der-1')

  const badLineage = await harness.run<{ status: string; error: { code: string } }>([
    'sessions', 'project', 'lineage', '--project', 'proj-1', '--session-id', 'ps-1', '--direction', 'origin', '--after', 'der-1', '--json',
  ])
  assert.equal(badLineage.exitCode, 1)
  assert.equal(badLineage.parsed?.error.code, 'invalid-input')

  const refs = await harness.run<{ status: string; value: { revocable: boolean } }>([
    'sessions', 'project', 'references', '--project', 'proj-1', '--session-id', 'ps-1', '--json',
  ])
  assert.equal(refs.exitCode, 0)
  assert.equal(refs.parsed?.value.revocable, false)

  const revokeBlocked = await harness.run<{ status: string; value: { revoked: boolean; references: { revocable: boolean } } }>([
    'sessions', 'project', 'revoke', '--operation-id', 'rev-1', '--project', 'proj-1', '--session-id', 'ps-1', '--json',
  ])
  assert.equal(revokeBlocked.exitCode, 0)
  assert.equal(revokeBlocked.parsed?.value.revoked, false)
  assert.equal(revokeBlocked.parsed?.value.references.revocable, false)

  revocable = true
  const revokeOk = await harness.run<{ status: string; value: { revoked: boolean; revokedAt: string } }>([
    'sessions', 'project', 'revoke', '--operation-id', 'rev-2', '--project', 'proj-1', '--session-id', 'ps-1', '--json',
  ])
  assert.equal(revokeOk.exitCode, 0)
  assert.equal(revokeOk.parsed?.value.revoked, true)
  assert.ok(revokeOk.parsed?.value.revokedAt)

  const readPage2 = await harness.run<{ status: string; value: { snapshotId: string; offset: number; limit: number; messages: unknown[] } }>([
    'sessions', 'project', 'read', '--project', 'proj-1', '--session-id', 'ps-1', '--page', '2', '--limit', '25', '--json',
  ])
  assert.equal(readPage2.exitCode, 0)
  assert.equal(readPage2.parsed?.value.snapshotId, 'snap-2')
  assert.equal(readPage2.parsed?.value.offset, 25)
  assert.equal(readPage2.parsed?.value.limit, 25)
  assert.deepEqual(calls.at(-1), { action: 'project-session.read', projectId: 'proj-1', sessionId: 'ps-1', snapshotId: 'snap-2', offset: 25, limit: 25 })

  hasReadySnapshot = false
  const readUnsynced = await harness.run<{ status: string; error: { code: string } }>([
    'sessions', 'project', 'read', '--project', 'proj-1', '--session-id', 'ps-1', '--json',
  ])
  assert.equal(readUnsynced.exitCode, 1)
  assert.equal(readUnsynced.parsed?.error.code, 'not-found')
  hasReadySnapshot = true

  const badRead = await harness.run<{ status: string; error: { code: string } }>([
    'sessions', 'project', 'read', '--project', 'proj-1', '--session-id', 'ps-1', '--offset', '0', '--page', '1', '--json',
  ])
  assert.equal(badRead.exitCode, 1)
  assert.equal(badRead.parsed?.error.code, 'invalid-input')

  const opts = await harness.run(['sessions', 'project', 'options', '--project', 'proj-1', '--json'])
  assert.equal(opts.exitCode, 0)

  const forkPrep = await harness.run(['sessions', 'project', 'fork-prepare', '--operation-id', 'fork-req-1', '--input-file', forkFile, '--json'])
  assert.equal(forkPrep.exitCode, 0)
  assert.equal(calls.at(-1)?.requestId, 'fork-req-1')

  const forkGet = await harness.run(['sessions', 'project', 'fork-get', '--project', 'proj-1', '--request-id', 'fork-req-1', '--json'])
  assert.equal(forkGet.exitCode, 0)
  const forkLoad = await harness.run(['sessions', 'project', 'fork-load', '--operation-id', 'fl-1', '--project', 'proj-1', '--request-id', 'fork-req-1', '--json'])
  assert.equal(forkLoad.exitCode, 0)
  const forkOpen = await harness.run(['sessions', 'project', 'fork-open', '--operation-id', 'fo-1', '--project', 'proj-1', '--request-id', 'fork-req-1', '--json'])
  assert.equal(forkOpen.exitCode, 0)

  const assigned = await harness.run<{ status: string; value: { bindingId: string } }>([
    'sessions', 'project', 'assignment', '--session-id', SAMPLE_SESSION_ID, '--instance-id', '/opt/icode', '--json',
  ])
  assert.equal(assigned.exitCode, 0)
  assert.equal(assigned.parsed?.value.bindingId, 'ps-1')
  assert.deepEqual(calls.at(-1), {
    action: 'project-session.assignment.get',
    sessionId: SAMPLE_SESSION_ID,
    nativeOwner: { adapterId: 'chrys', instanceId: '/opt/icode', environment: 'local' },
  })
})

caseTest('attribution CLI commands and error mapping cover all error categories accurately', {
  category: 'unit',
  reason: 'Verifies code-attribution CLI queries/mutations and deterministic mapping of SharedSessionError, AttributionBlocked, TransportError, HTTP status errors, and unknown failures to PluginCliResult codes.',
}, async () => {
  const calls: Array<Record<string, unknown>> = []
  let failWith: unknown
  const operations = createCodeAttributionCliOperationCache()

  const harness = createPluginCliHarness({
    componentId: 'code-attribution',
    componentVersion: '1.2.3',
    contributions: codeAttributionCliContributions,
    validateSchemas: true,
    execute: ({ action, values }) => executeCodeAttributionCli({ action, values }, {
      operations,
      async call(request) {
        if (failWith !== undefined) {
          const error = failWith
          failWith = undefined
          throw error
        }
        calls.push(request)
        if (request.action === 'attribution.refresh') return { items: [], nextCursor: 'pending-page', repositoryAuthority: ['conn-1'], sweep: { discovered: 10, examined: 3, computed: 2, remaining: 7, skipped: [{ number: 42, reason: 'budget-exhausted' }] } }
        if (request.action === 'attribution.list') {
          return {
            items: [{
              repositoryKey: 'github.com/org/repo', number: 42, verdict: 'caused',
              attributedAddedLines: 18, totalAddedLines: 20, bySource: { commit: 18 },
              sourceOfTruth: 'commit', lineCompleteness: 'complete', coverageState: 'complete',
              reasons: [], sessionCount: 1, attributedFiles: 2, totalFiles: 2, excludedFiles: 0,
              hasCommitClaim: true, updatedAt: '2026-11-26T00:00:00Z',
            }],
            repositoryAuthority: ['conn-1'],
          }
        }
        if (request.action === 'report.adoptions') {
          return { items: [{ repositoryIdentity: 'github.com/org/repo', commitSha: SAMPLE_SHA, path: 'src/a.ts', sessionId: SAMPLE_SESSION_ID, match: 'file_exact', evidenceQuality: 'exact', adoptedLines: 10, observedAt: '2026-11-28T00:00:00Z' }] }
        }
        if (request.action === 'config.set') {
          return { config: { attributionMode: request.attributionMode ?? 'teams', ...(request.authorNote === 'off' ? {} : { authorNote: request.authorNote }) } }
        }
        if (request.action === 'hooks.inspect') {
          return {
            state: 'healthy',
            mode: 'teams',
            consentEnabled: true,
            entries: [{
              id: 'git-0123456789abcdef-post-commit',
              registrationId: 'git-0123456789abcdef-post-commit',
              nativeId: 'teams.code-attribution.git-0123456789abcdef-post-commit',
              tool: 'git',
              kind: 'post-commit',
              label: '/work/repo · post-commit',
              repository: '/work/repo',
              target: '/work/repo/.git/hooks/post-commit',
              state: 'installed',
              status: 'installed',
            }],
            registrations: [],
            repositories: [{ root: '/work/repo', declared: true }],
          }
        }
        if (request.action === 'hooks.install') return { mode: 'teams', repositories: 1, installed: 1 }
        if (request.action === 'hooks.remove') return { removed: 1 }
        if (request.action === 'hooks.executions') {
          return {
            executions: [{ id: 'exec-1', registrationId: 'teams.code-attribution.git-0123456789abcdef-post-commit', event: 'post-commit', state: 'completed', startedAt: '2026-12-28T00:00:00Z' }],
            total: 1,
          }
        }
        return { outcome: 'ok', action: request.action }
      },
    }),
  })

  const listHuman = await harness.run([
    'attribution', 'list', '--repository-key', 'github.com/org/repo', '--verdict', 'caused', '--source', 'commit', '--limit', '10',
  ])
  assert.equal(listHuman.exitCode, 0)
  assert.match(listHuman.stdout, /github\.com\/org\/repo/)
  assert.deepEqual(calls.at(-1), {
    action: 'attribution.list',
    repositoryKey: 'github.com/org/repo',
    verdict: 'caused',
    source: 'commit',
    limit: 10,
  })

  const refreshed = await harness.run(['attribution', 'refresh', '--operation-id', 'refresh-human', '--budget-ms', '100'])
  assert.equal(refreshed.exitCode, 0)
  assert.match(refreshed.stdout, /sweep.remaining: 7/)
  assert.match(refreshed.stdout, /budget-exhausted/)
  assert.match(refreshed.stdout, /conn-1/)
  assert.match(refreshed.stdout, /nextCursor: pending-page/)
  const refreshJson = await harness.run<{ status: string; value: { sweep: { remaining: number; skipped: unknown[] }; repositoryAuthority: string[] } }>(['attribution', 'refresh', '--operation-id', 'refresh-json', '--budget-ms', '100', '--json'])
  assert.equal(refreshJson.parsed?.value.sweep.remaining, 7)
  assert.deepEqual(refreshJson.parsed?.value.repositoryAuthority, ['conn-1'])
  assert.deepEqual(refreshJson.parsed?.value.sweep.skipped, [{ number: 42, reason: 'budget-exhausted' }])

  assert.equal((await harness.run(['attribution', 'get', '--repository-key', 'github.com/org/repo', '--number', '42', '--json'])).exitCode, 0)
  assert.equal((await harness.run(['attribution', 'locate', '--url', 'https://github.com/org/repo/pull/42', '--json'])).exitCode, 0)
  assert.equal((await harness.run(['attribution', 'diff', '--repository-key', 'github.com/org/repo', '--number', '42', '--path', 'src/a.ts', '--mode', 'full', '--json'])).exitCode, 0)
  assert.equal((await harness.run(['attribution', 'commit', '--operation-id', 'ac-1', '--repository', '/work/repo', '--sha', SAMPLE_SHA, '--json'])).exitCode, 0)

  const adoptionsRes = await harness.run(['attribution', 'adoptions', '--repository-identity', 'github.com/org/repo', '--commit-sha', SAMPLE_SHA, '--json'])
  assert.equal(adoptionsRes.exitCode, 0)
  assert.deepEqual(calls.at(-1), { action: 'report.adoptions', repositoryIdentity: 'github.com/org/repo', commitSha: SAMPLE_SHA })

  const hooksInspectRes = await harness.run<{ status: string; value: { state: string; entries: Array<{ nativeId: string; state: string }>; repositories: Array<{ root: string; declared: boolean }> } }>(['attribution', 'hooks', 'inspect', '--refresh', '--json'])
  assert.equal(hooksInspectRes.exitCode, 0)
  assert.equal(hooksInspectRes.parsed?.value.state, 'healthy')
  assert.equal(hooksInspectRes.parsed?.value.entries[0]?.nativeId, 'teams.code-attribution.git-0123456789abcdef-post-commit')
  assert.deepEqual(hooksInspectRes.parsed?.value.repositories, [{ root: '/work/repo', declared: true }])
  assert.deepEqual(calls.at(-1), { action: 'hooks.inspect', refresh: true })

  const hooksInstallRes = await harness.run<{ status: string; value: { installed: number; repositories: number; mode: string } }>(['attribution', 'hooks', 'install', '--operation-id', 'ca-hooks-ins-1', '--json'])
  assert.equal(hooksInstallRes.exitCode, 0)
  assert.deepEqual(hooksInstallRes.parsed?.value, { mode: 'teams', repositories: 1, installed: 1 })
  assert.deepEqual(calls.at(-1), { action: 'hooks.install' })

  const hooksExecRes = await harness.run<{ status: string; value: { executions: Array<{ id: string; event: string; state: string }>; total: number } }>(['attribution', 'hooks', 'executions', '--limit', '10', '--json'])
  assert.equal(hooksExecRes.exitCode, 0)
  assert.equal(hooksExecRes.parsed?.value.total, 1)
  assert.equal(hooksExecRes.parsed?.value.executions[0]?.event, 'post-commit')
  assert.deepEqual(calls.at(-1), { action: 'hooks.executions', limit: 10 })

  const hooksRemoveRes = await harness.run<{ status: string; value: { removed: number } }>(['attribution', 'hooks', 'remove', '--operation-id', 'ca-hooks-rm-1', '--json'])
  assert.equal(hooksRemoveRes.exitCode, 0)
  assert.deepEqual(hooksRemoveRes.parsed?.value, { removed: 1 })
  assert.deepEqual(calls.at(-1), { action: 'hooks.remove' })

  const cfgRes = await harness.run(['attribution', 'config', 'set', '--operation-id', 'cfg-attr-1', '--attribution-mode', 'teams', '--author-note', 'github', '--json'])
  assert.equal(cfgRes.exitCode, 0)
  assert.deepEqual(calls.at(-1), { action: 'config.set', attributionMode: 'teams', authorNote: 'github' })
  const countAfterCfg = calls.length
  const cfgReplay = await harness.run(['attribution', 'config', 'set', '--operation-id', 'cfg-attr-1', '--attribution-mode', 'teams', '--author-note', 'github', '--json'])
  assert.equal(cfgReplay.exitCode, 0)
  assert.equal(calls.length, countAfterCfg)
  const cfgConflict = await harness.run<{ status: string; error: { code: string } }>([
    'attribution', 'config', 'set', '--operation-id', 'cfg-attr-1', '--attribution-mode', 'git-ai', '--json',
  ])
  assert.equal(cfgConflict.exitCode, 1)
  assert.equal(cfgConflict.parsed?.error.code, 'revision-conflict')

  const badUrl = await harness.run<{ status: string; error: { code: string } }>([
    'attribution', 'locate', '--url', 'not-a-url', '--json',
  ])
  assert.equal(badUrl.exitCode, 1)
  assert.equal(badUrl.parsed?.error.code, 'invalid-input')

  assert.equal(mapDataPlatformCliError(new SharedSessionError('permission-denied', 'forbidden', 403)).status, 'rejected')
  assert.deepEqual(mapDataPlatformCliError(new SharedSessionError('permission-denied', 'forbidden', 403)), {
    status: 'rejected', error: { code: 'permission-denied', message: 'permission-denied: forbidden' },
  })
  assert.equal((mapDataPlatformCliError(new SharedSessionError('not-found', 'missing', 404)) as { error: { code: string } }).error.code, 'not-found')
  assert.equal((mapDataPlatformCliError(new SharedSessionError('operation-conflict', 'reused', 409)) as { error: { code: string } }).error.code, 'revision-conflict')
  assert.equal((mapDataPlatformCliError(new SharedSessionError('publication-pending', 'not ready', 503)) as { error: { code: string } }).error.code, 'unsupported')

  assert.deepEqual(mapSessionManagementCliError(new SharedSessionError('permission-denied', 'forbidden', 403)), {
    status: 'rejected', error: { code: 'permission-denied', message: 'permission-denied: forbidden' },
  })
  assert.equal((mapSessionManagementCliError(new SharedSessionError('not-found', 'missing', 404)) as { error: { code: string } }).error.code, 'not-found')
  assert.equal((mapSessionManagementCliError(new SharedSessionError('operation-conflict', 'reused', 409)) as { error: { code: string } }).error.code, 'revision-conflict')
  assert.equal((mapSessionManagementCliError(new SharedSessionError('publication-pending', 'not ready', 503)) as { error: { code: string } }).error.code, 'unsupported')

  assert.equal((mapDataPlatformCliError(new TransportError('blocked', '403')) as { error: { code: string } }).error.code, 'permission-denied')
  assert.equal((mapDataPlatformCliError(new TransportError('conflict', '409')) as { error: { code: string } }).error.code, 'revision-conflict')
  assert.equal((mapDataPlatformCliError(new TransportError('unavailable', 'offline')) as { error: { code: string } }).error.code, 'unsupported')
  assert.deepEqual(mapDataPlatformCliError(new TransportError('retry', 'timeout')), {
    status: 'unknown', error: { code: 'result-unknown', message: 'timeout' },
  })

  assert.equal((mapCodeAttributionCliError(new AttributionBlocked('repository_unmapped', 'unmapped')) as { error: { code: string } }).error.code, 'not-found')
  assert.equal((mapCodeAttributionCliError(new AttributionBlocked('commit_judgment_exists', 'exists')) as { error: { code: string } }).error.code, 'revision-conflict')
  assert.equal((mapCodeAttributionCliError(new AttributionBlocked('scm_unavailable', 'down')) as { error: { code: string } }).error.code, 'unsupported')

  assert.equal((mapCodeAttributionCliError(new TransportError('blocked', '403')) as { error: { code: string } }).error.code, 'permission-denied')
  assert.equal((mapCodeAttributionCliError(new TransportError('conflict', '409')) as { error: { code: string } }).error.code, 'revision-conflict')
  assert.equal((mapCodeAttributionCliError(new TransportError('unavailable', 'offline')) as { error: { code: string } }).error.code, 'unsupported')
  assert.deepEqual(mapCodeAttributionCliError(new TransportError('retry', 'timeout')), {
    status: 'unknown', error: { code: 'result-unknown', message: 'timeout' },
  })

  failWith = new Error('unexpected socket reset')
  const unknownRun = await harness.run<{ status: string; error: { code: string } }>(['attribution', 'list', '--json'])
  assert.equal(unknownRun.exitCode, 3)
  assert.equal(unknownRun.parsed?.status, 'unknown')
  assert.equal(unknownRun.parsed?.error.code, 'result-unknown')
})

caseTest('real dataPlatformClient, sessionManagementClient, and codeAttributionClient route CLI envelopes to live handlers without PostgreSQL', {
  category: 'unit',
  reason: 'Exercises the real data-platform, session-management, and code-attribution client plugin entry points in-process with stubbed peer calls to prove CLI routing and session-management claimProjectStream authority checks.',
}, async test => {
  const dataDir = await mkdtemp(join(tmpdir(), 'dp-cli-plugin-'))
  const smDataDir = await mkdtemp(join(tmpdir(), 'sm-cli-plugin-'))
  const observed = observedTestContext('dp-cli-plugin-test')
  test.after(async () => {
    await observed.context.fiber.dispose()
    await rm(dataDir, { recursive: true, force: true })
    await rm(smDataDir, { recursive: true, force: true })
  })

  const globalRef = globalThis as { BUNDLE_VERSION?: string }
  const previousBundleVersion = globalRef.BUNDLE_VERSION
  globalRef.BUNDLE_VERSION = '1.2.3-test'
  test.after(() => {
    if (previousBundleVersion === undefined) delete globalRef.BUNDLE_VERSION
    else globalRef.BUNDLE_VERSION = previousBundleVersion
  })

  const { default: dataPlatformClient } = await import('../../../domain/data-platform/src/client/index.js')
  await dataPlatformClient(observed.context as unknown as Parameters<typeof dataPlatformClient>[0], {
    dataDir,
    businessUrl: 'https://teams.example.test',
    lifecycle: 'installation-validation',
  })

  const service = observed.context.get('data-platform') as DataPlatformService
  assert.ok(service)

  const { default: sessionManagementClient } = await import('../../../domain/session-management/src/client/index.js')
  await sessionManagementClient(observed.context as unknown as Parameters<typeof sessionManagementClient>[0], {
    dataDir: smDataDir,
    businessUrl: 'https://teams.example.test',
    lifecycle: 'installation-validation',
  })

  const smService = observed.context.get('session-management') as SessionManagementClientService
  assert.ok(smService)

  const boundInvokes: Array<{ componentId: string; input: unknown }> = []
  const fakeCallPlugin = async (pluginId: string, input: unknown) => {
    const req = input as Record<string, unknown>
    if (pluginId === 'account-access' && req.action === 'status') {
      return { account: { userId: 'alice', username: 'alice' } }
    }
    if (pluginId === 'account-access' && req.action === 'request-identity') {
      return { contractVersion: 1, subject: 'alice', serviceBindingId: `sha256:${'a'.repeat(64)}` }
    }
    if (pluginId === 'account-access' && req.action === 'invoke-bound') {
      boundInvokes.push({ componentId: String(req.componentId), input: req.input })
      const inner = req.input as Record<string, unknown>
      if (inner.action === 'project-session.claim') {
        return { sessionId: 'ps-direct-1', projectId: inner.projectId, scope: { kind: 'project-session', projectId: inner.projectId }, bindingId: 'ps-direct-1', scopeRevision: 1, streamId: inner.streamId }
      }
      if (inner.action === 'project-session.revoke') {
        return { revoked: true, revokedAt: '2026-11-26T00:00:00Z', references: { sessionId: inner.sessionId, references: [], revocable: true } }
      }
    }
    if (pluginId === 'hook-management') {
      return { hooks: [], targets: [] }
    }
    throw Object.assign(new Error(`unexpected peer call ${pluginId}:${String(req.action)}`), { status: 400 })
  }

  const statusResult = await service.call({ action: 'status', values: {} }, fakeCallPlugin) as { status: string; value: { componentId: string; auth: string } }
  assert.equal(statusResult.status, 'ok')
  assert.equal(statusResult.value.componentId, 'data-platform')
  assert.equal(statusResult.value.auth, 'ready')

  await assert.rejects(
    () => service.call({
      action: 'project-session.claim',
      values: { 'operation-id': 'claim-op-dp', project: 'proj-live', 'stream-id': 'stream-live' },
    }, fakeCallPlugin),
    /unknown action project-session\.claim/,
  )

  const claimResult = await smService.call({
    action: 'project-session.claim',
    values: { 'operation-id': 'claim-op-1', project: 'proj-live', 'stream-id': 'stream-live' },
  }, fakeCallPlugin) as { status: string; value: { sessionId: string; streamId: string } }
  assert.equal(claimResult.status, 'ok')
  assert.equal(claimResult.value.sessionId, 'ps-direct-1')
  assert.deepEqual(boundInvokes[0], {
    componentId: 'session-management-server',
    input: { action: 'project-session.claim', projectId: 'proj-live', streamId: 'stream-live' },
  })

  const revokeResult = await smService.call({
    action: 'project-session.revoke',
    values: { 'operation-id': 'rev-op-1', project: 'proj-live', 'session-id': 'ps-direct-1' },
  }, fakeCallPlugin) as { status: string; value: { revoked: boolean } }
  assert.equal(revokeResult.status, 'ok')
  assert.equal(revokeResult.value.revoked, true)

  const noChannel = await smService.call({
    action: 'project-session.claim',
    values: { 'operation-id': 'claim-op-2', project: 'proj-live', 'stream-id': 'stream-live' },
  }) as { status: string; error: { code: string } }
  assert.equal(noChannel.status, 'rejected')
  assert.equal(noChannel.error.code, 'unsupported')

  const attrDataDir = await mkdtemp(join(tmpdir(), 'ca-cli-plugin-'))
  test.after(() => rm(attrDataDir, { recursive: true, force: true }))
  const { default: codeAttributionClient } = await import('../../../domain/code-attribution/src/client/index.js')
  await codeAttributionClient(observed.context as unknown as Parameters<typeof codeAttributionClient>[0], {
    dataDir: attrDataDir,
    businessUrl: 'https://teams.example.test',
    lifecycle: 'installation-validation',
  })
  const attrService = observed.context.get('code-attribution') as CodeAttributionService
  assert.ok(attrService)
  const attrSet = await attrService.call({
    action: 'config.set',
    values: { 'operation-id': 'ca-cfg-1', 'author-note': 'github' },
  }, fakeCallPlugin) as { status: string; value: { config: { attributionMode: string; authorNote?: string } } }
  assert.equal(attrSet.status, 'ok')
  assert.equal(attrSet.value.config.attributionMode, 'teams')
  assert.equal(attrSet.value.config.authorNote, 'github')
  const attrGet = await attrService.call({ action: 'config.get', values: {} }, fakeCallPlugin) as { status: string; value: { attributionMode: string; authorNote?: string } }
  assert.equal(attrGet.status, 'ok')
  assert.equal(attrGet.value.authorNote, 'github')
})

caseTest('new hooks maintenance, capture recovery, multiplexed report, and operation-id cache cover data-platform client write commands', {
  category: 'unit',
  reason: 'Verifies data-platform CLI hooks maintenance, capture recovery, multiplexed report queries, revision checks, operation-id replay and cross-action conflict across client write commands, and invalid-input no-side-effect behavior.',
}, async () => {
  const calls: Array<Record<string, unknown>> = []
  let failWith: unknown
  const operations = createDataPlatformCliOperationCache()
  const revisionHex = 'a'.repeat(64)

  const harness = createPluginCliHarness({
    componentId: 'data-platform',
    componentVersion: '1.2.3',
    contributions: dataPlatformCliContributions,
    validateSchemas: true,
    execute: ({ action, values }) => executeDataPlatformCli({ action, values }, {
      operations,
      async call(request) {
        if (failWith !== undefined) {
          const error = failWith
          failWith = undefined
          throw error
        }
        calls.push(request)
        switch (request.action) {
          case 'hooks.repair':
            return { repaired: true, hooks: { state: 'healthy', icodeBound: true, entries: [], repositories: [] } }
          case 'hooks.forget':
            return { state: 'healthy', icodeBound: true, entries: [], repositories: [] }
          case 'hooks.discard':
            return { discarded: ['stale-1'], retired: ['/home/user/.chrys/hooks/hooks.yaml'], hooks: { state: 'healthy', icodeBound: true, entries: [], repositories: [] } }
          case 'shared-session.capture.operation':
            return { fingerprint: revisionHex, scope: { kind: 'personal-session', sessionSpaceId: 'space-1' }, state: 'opening' }
          case 'shared-session.capture.abandon':
            return { state: 'aborted' }
          case 'shared-session.capture.abort':
            return { outcome: 'discarded' }
          case 'report.sessions':
            return { items: [{ sessionId: SAMPLE_SESSION_ID, turns: 3, messages: 6, totalTokens: 500, capture: 'ok', capturedAt: '2026-11-28T00:00:00Z' }], nextCursor: 'next-1' }
          case 'report.events':
            return { items: [{ sessionId: SAMPLE_SESSION_ID, sequence: 1, eventType: 'turn', at: '2026-11-28T00:00:00Z', coverage: 'event' }], truncated: false }
          case 'report.stats':
            return { items: [{ bucket: '2026-11-28', sessions: 1, turns: 3, events: 5, gaps: 0, unparsed: 0 }], from: request.from, to: request.to }
          case 'report.bodyStatus':
            return { bodyState: 'consistent', checked: 1, total: 1, objects: [] }
          case 'consent.set':
            return { consent: { enabled: request.enabled, bindingState: 'bound' }, hooks: { outcome: request.enabled ? 'registered' : 'removed' } }
          case 'hooks.install':
            return { hooks: { icode: { state: 'installed' } } }
          default:
            return { ok: true, action: request.action }
        }
      },
    }),
  })

  const targetJson = JSON.stringify({ tool: 'chrys', configRoot: '/home/user/.chrys' })
  const repairRes = await harness.run<{ status: string; value: { repaired: boolean } }>([
    'sessions', 'hooks', 'repair', '--operation-id', 'hr-1', '--registration', 'session-start', '--target', targetJson, '--expected-revision', revisionHex, '--json',
  ])
  assert.equal(repairRes.exitCode, 0)
  assert.equal(repairRes.parsed?.value.repaired, true)
  const countAfterRepair = calls.length

  const repairReplay = await harness.run<{ status: string; value: { repaired: boolean } }>([
    'sessions', 'hooks', 'repair', '--operation-id', 'hr-1', '--registration', 'session-start', '--target', targetJson, '--expected-revision', revisionHex, '--json',
  ])
  assert.equal(repairReplay.exitCode, 0)
  assert.equal(calls.length, countAfterRepair, 'hooks.repair replay must return cached receipt')

  const repairConflict = await harness.run<{ status: string; error: { code: string } }>([
    'sessions', 'hooks', 'repair', '--operation-id', 'hr-1', '--registration', 'after-turn', '--target', targetJson, '--expected-revision', revisionHex, '--json',
  ])
  assert.equal(repairConflict.exitCode, 1)
  assert.equal(repairConflict.parsed?.error.code, 'revision-conflict')

  const badRevision = await executeDataPlatformCli({
    action: 'hooks.repair',
    values: { 'operation-id': 'hr-bad', registration: 'session-start', target: targetJson, 'expected-revision': 'not-a-64-hex-sha' },
  }, {
    operations,
    async call(request) { calls.push(request); return {} },
  })
  assert.equal(badRevision.status, 'rejected')
  if (badRevision.status === 'rejected') assert.equal(badRevision.error.code, 'invalid-input')
  assert.equal(calls.length, countAfterRepair, 'invalid expected-revision must not dispatch')

  const forgetRes = await harness.run([
    'sessions', 'hooks', 'forget', '--operation-id', 'hf-1', '--registration', 'session-start', '--target', targetJson, '--expected-revision', revisionHex, '--json',
  ])
  assert.equal(forgetRes.exitCode, 0)
  assert.equal(calls.at(-1)?.action, 'hooks.forget')

  const discardIcode = await harness.run(['sessions', 'hooks', 'discard', '--operation-id', 'hd-1', '--config-root', '/home/user/.chrys', '--json'])
  assert.equal(discardIcode.exitCode, 0)
  assert.deepEqual(calls.at(-1), { action: 'hooks.discard', configRoot: resolve('/home/user/.chrys') })

  const discardGit = await harness.run(['sessions', 'hooks', 'discard', '--operation-id', 'hd-2', '--repo', '/work/repo', '--kind', 'post-commit', '--json'])
  assert.equal(discardGit.exitCode, 0)
  assert.deepEqual(calls.at(-1), { action: 'hooks.discard', repo: resolve('/work/repo'), kind: 'post-commit' })

  const countBeforeBadDiscard = calls.length
  const mixedDiscard = await harness.run<{ status: string; error: { code: string } }>([
    'sessions', 'hooks', 'discard', '--operation-id', 'hd-bad', '--config-root', '/home/user/.chrys', '--repo', '/work/repo', '--kind', 'post-commit', '--json',
  ])
  assert.equal(mixedDiscard.exitCode, 1)
  assert.equal(mixedDiscard.parsed?.error.code, 'invalid-input')
  assert.equal(calls.length, countBeforeBadDiscard)

  failWith = new Error('该绑定下没有本插件的登记（可能已被清理）：/work/repo · post-commit')
  const discardMissing = await harness.run<{ status: string; error: { code: string } }>([
    'sessions', 'hooks', 'discard', '--operation-id', 'hd-missing', '--repo', '/work/repo', '--kind', 'post-commit', '--json',
  ])
  assert.equal(discardMissing.exitCode, 1)
  assert.equal(discardMissing.parsed?.error.code, 'not-found')

  const capStatus = await harness.run<{ status: string; value: { state: string } }>([
    'sessions', 'capture-status', '--operation-id', 'cap-1', '--json',
  ])
  assert.equal(capStatus.exitCode, 0)
  assert.equal(capStatus.parsed?.value.state, 'opening')
  assert.deepEqual(calls.at(-1), { action: 'shared-session.capture.operation', operationId: 'cap-1' })

  const scopeJson = JSON.stringify({ kind: 'personal-session', sessionSpaceId: 'space-1' })
  const capAbandon = await harness.run<{ status: string; value: { state: string } }>([
    'sessions', 'capture-abandon', '--operation-id', 'ab-1', '--target-operation-id', 'cap-1', '--scope', scopeJson, '--json',
  ])
  assert.equal(capAbandon.exitCode, 0)
  assert.equal(capAbandon.parsed?.value.state, 'aborted')
  assert.deepEqual(calls.at(-1), { action: 'shared-session.capture.abandon', operationId: 'cap-1', scope: { kind: 'personal-session', sessionSpaceId: 'space-1' } })

  failWith = new Error('capture-operation-not-uncertain')
  const abandonConflict = await harness.run<{ status: string; error: { code: string } }>([
    'sessions', 'capture-abandon', '--operation-id', 'ab-2', '--target-operation-id', 'cap-1', '--scope', scopeJson, '--json',
  ])
  assert.equal(abandonConflict.exitCode, 1)
  assert.equal(abandonConflict.parsed?.error.code, 'revision-conflict')

  const capAbort = await harness.run<{ status: string; value: { outcome: string } }>([
    'sessions', 'capture-abort', '--operation-id', 'abt-1', '--session-id', SAMPLE_SESSION_ID, '--workspace-id', 'ws-1', '--instance-id', '/opt/icode', '--scope', scopeJson, '--json',
  ])
  assert.equal(capAbort.exitCode, 0)
  assert.equal(capAbort.parsed?.value.outcome, 'discarded')
  assert.deepEqual(calls.at(-1), {
    action: 'shared-session.capture.abort',
    sessionId: SAMPLE_SESSION_ID,
    workspaceId: 'ws-1',
    nativeOwner: { adapterId: 'chrys', instanceId: '/opt/icode', environment: 'local' },
    scope: { kind: 'personal-session', sessionSpaceId: 'space-1' },
  })

  failWith = new Error('capture-not-found')
  const abortMissing = await harness.run<{ status: string; error: { code: string } }>([
    'sessions', 'capture-abort', '--operation-id', 'abt-2', '--session-id', SAMPLE_SESSION_ID, '--workspace-id', 'ws-1', '--instance-id', '/opt/icode', '--json',
  ])
  assert.equal(abortMissing.exitCode, 1)
  assert.equal(abortMissing.parsed?.error.code, 'not-found')

  assert.equal((await harness.run(['sessions', 'report', '--kind', 'sessions', '--limit', '10', '--json'])).exitCode, 0)
  assert.deepEqual(calls.at(-1), { action: 'report.sessions', limit: 10 })

  assert.equal((await harness.run(['sessions', 'report', '--kind', 'events', '--session-id', SAMPLE_SESSION_ID, '--event-type', 'turn', '--limit', '5', '--json'])).exitCode, 0)
  assert.deepEqual(calls.at(-1), { action: 'report.events', sessionId: SAMPLE_SESSION_ID, eventType: 'turn', limit: 5 })

  const movedAdoptions = await harness.run(['sessions', 'report', '--kind', 'adoptions', '--json'])
  assert.equal(movedAdoptions.exitCode, 2)
  const movedAdoptionsDirect = await executeDataPlatformCli({
    action: 'report.query',
    values: { kind: 'adoptions' },
  }, {
    operations,
    async call(request) { calls.push(request); return {} },
  })
  assert.equal(movedAdoptionsDirect.status, 'rejected')
  if (movedAdoptionsDirect.status === 'rejected') assert.equal(movedAdoptionsDirect.error.code, 'invalid-input')

  assert.equal((await harness.run(['sessions', 'report', '--kind', 'stats', '--from', '2026-11-01', '--to', '2026-11-28', '--json'])).exitCode, 0)
  assert.deepEqual(calls.at(-1), { action: 'report.stats', from: '2026-11-01', to: '2026-11-28' })

  assert.equal((await harness.run(['sessions', 'report', '--kind', 'body-status', '--session-id', SAMPLE_SESSION_ID, '--json'])).exitCode, 0)
  assert.deepEqual(calls.at(-1), { action: 'report.bodyStatus', sessionId: SAMPLE_SESSION_ID })

  const countBeforeBadReport = calls.length
  const badReport = await harness.run<{ status: string; error: { code: string } }>([
    'sessions', 'report', '--kind', 'sessions', '--from', '2026-11-01', '--json',
  ])
  assert.equal(badReport.exitCode, 1)
  assert.equal(badReport.parsed?.error.code, 'invalid-input')
  assert.equal(calls.length, countBeforeBadReport)

  const consentFirst = await harness.run(['sessions', 'consent', 'set', '--operation-id', 'op-shared-1', '--enabled=true', '--json'])
  assert.equal(consentFirst.exitCode, 0)
  const countAfterConsent = calls.length

  const consentReplay = await harness.run(['sessions', 'consent', 'set', '--operation-id', 'op-shared-1', '--enabled=true', '--json'])
  assert.equal(consentReplay.exitCode, 0)
  assert.equal(calls.length, countAfterConsent, 'replaying consent.set with same operation-id must return cached receipt')

  const consentDiffPayload = await harness.run<{ status: string; error: { code: string } }>([
    'sessions', 'consent', 'set', '--operation-id', 'op-shared-1', '--enabled=false', '--json',
  ])
  assert.equal(consentDiffPayload.exitCode, 1)
  assert.equal(consentDiffPayload.parsed?.error.code, 'revision-conflict')

  const crossAction = await harness.run<{ status: string; error: { code: string } }>([
    'sessions', 'hooks', 'install', '--operation-id', 'op-shared-1', '--json',
  ])
  assert.equal(crossAction.exitCode, 1)
  assert.equal(crossAction.parsed?.error.code, 'revision-conflict')
  assert.equal(calls.length, countAfterConsent, 'conflicting operation-id across actions must not dispatch')
})

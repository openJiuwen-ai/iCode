// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { Transport } from '../../../domain/code-attribution/src/client/transport.js'
import { sessionText } from '../../support/data-platform/shared-session-fixture.js'
import { randomUUID } from 'node:crypto'
import { realpathSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { caseTest, checkpoint, flowTest, type Assertions } from '../../../../engineering/testing/flow-test.js'
import { bindObservedOperation } from '../../../../engineering/testing/observed-operation-flow.js'
import { configureGroupAdministrators } from '../../../../engineering/testing/service-pg.js'
import { createBusinessHost } from '../../../../framework/service/business-host/src/runtime/server.js'
import type { CallClientPlugin } from '../../../../framework/shared/plugin-contracts/calls.js'
import type { TelemetryRecord } from '../../../../observability/telemetry/contracts/evidence.js'
import { traceHeaders } from '../../../../observability/telemetry/src/telemetry.js'
import type {
  AssociateOutcome,
  AttributionConfigResult,
  AttributionDetailResult,
  AttributionListResult,
  AttributionStatusProjection,
  CalibrationResult,
  DiffPageResult,
  GitAiInspection,
} from '../../../domain/code-attribution/src/contract.js'
import { startRealDataPlatformClient, startRealCodeAttributionClient } from '../../support/data-platform/boundary-clients.js'
import { createIsolatedDatabase } from '../../support/data-platform/boundary-host.js'
import { sha256Hex, REPOSITORY_HOST, REPOSITORY_PATH, REPOSITORY_KEY, startStubCodeHub, initTempGitRepository } from '../../support/data-platform/boundary-repository.js'
import { packCodeAttributionServer } from '../../../domain/code-attribution/pack.js'
import type {
  CollectionResult,
  ConsentResult,
  DiagnosticsResult,
  LocalSyncResult,
  QueuePage,
  SessionSource,
  StatusProjection,
} from '../../../domain/data-platform/src/contract.js'
import type { DataPlatformService } from '../../../domain/data-platform/src/client/index.js'
import { packDataPlatformServer } from '../../../domain/data-platform/src/service/pack.js'
import { packSessionManagementServer } from '../../../domain/session-management/pack.js'
import { packAccountService } from '../../../foundation/account-access/src/service/pack.js'
import { packProjectManagementService } from '../../../foundation/project-management/src/service/pack.js'
import { packTeamGroupsService } from '../../../foundation/team-groups/src/service/pack.js'
import { codexCapturePeer } from '../../support/data-platform/codex-capture.js'
import { dataAccessTestKeys, signedDataAccessRelease } from '../../support/data-access/harness.js'

async function applyCoreServerPlugins(
  hostUrl: string,
  managementToken: string,
  artifactRoot: string,
  assertEqual: (actual: unknown, expected: unknown, message?: string) => void,
): Promise<void> {
  await mkdir(artifactRoot, { recursive: true })
  const plugins = [
    ['account-access-server', packAccountService, '4.0.15'],
    ['team-groups-server', packTeamGroupsService, '2.0.4'],
    ['project-management-server', packProjectManagementService, '1.2.0'],
    ['data-platform-server', packDataPlatformServer, '1.2.0'],
    ['session-management-server', packSessionManagementServer, '1.0.0'],
    ['code-attribution-server', packCodeAttributionServer, '1.0.0'],
  ] as const
  for (const [componentId, pack, version] of plugins) {
    const file = join(artifactRoot, `${componentId}.json`)
    await pack(version, file)
    const bytes = await readFile(file)
    const artifact = JSON.parse(bytes.toString()) as { dependencies?: unknown }
    const release = signedDataAccessRelease(componentId, version, bytes, artifact.dependencies as never)
    const response = await fetch(`${hostUrl}/components/apply`, {
      method: 'POST',
      headers: { authorization: `Bearer ${managementToken}`, 'content-type': 'application/json' },
      body: JSON.stringify({ release, artifact: bytes.toString('base64') }),
    })
    assertEqual(response.status, 200, `${componentId}: ${await response.text()}`)
  }
}

function createHostBridgedCallPlugin(
  hostUrl: string,
  subject: string,
  accessToken: string,
  options: { agentSources?: unknown[]; dataPlatform?: DataPlatformService } = {},
): CallClientPlugin {
  const identity = { contractVersion: 1, subject, serviceBindingId: `sha256:${'b'.repeat(64)}` }
  const bridge: CallClientPlugin = async (pluginId, input) => {
    const req = (input && typeof input === 'object' ? input : {}) as Record<string, unknown>
    if (pluginId === 'account-access') {
      if (req.action === 'status') return { account: { signedIn: true, userId: subject } }
      if (req.action === 'request-identity') return identity
      if (req.action === 'invoke' || req.action === 'invoke-bound') {
        const componentId = String(req.componentId)
        const response = await fetch(`${hostUrl}/business/${componentId}/call`, {
          method: 'POST',
          headers: { authorization: `Bearer ${accessToken}`, 'content-type': 'application/json' },
          body: JSON.stringify({ input: req.input }),
        })
        const body = await response.json().catch(() => ({ error: `HTTP ${response.status}` })) as Record<string, unknown>
        if (!response.ok) {
          throw new Error(`${String(body.error ?? 'business call failed')} (${response.status})`)
        }
        return body
      }
      throw new Error(`unexpected account-access action: ${String(req.action)}`)
    }
    if (pluginId === 'data-platform' && options.dataPlatform) {
      return await options.dataPlatform.call(req, bridge)
    }
    if (pluginId === 'hook-management') {
      if (req.action === 'hook.targets.list') return { targets: [] }
      if (req.action === 'hooks.list') return { registrations: [] }
      if (req.action === 'hooks.check') return { registrations: [] }
      if (req.action === 'hooks.bindings') return { bindings: [] }
      if (req.action === 'hook.targets.declare') return { ok: true, repositories: Array.isArray(req.repositories) ? req.repositories : [] }
      if (req.action === 'hook.targets.probe') return { usable: false, state: 'vanished', reason: 'not configured in boundary fixture' }
      if (req.action === 'hooks.register' || req.action === 'hooks.remove') return { changed: 0 }
      return { ok: true }
    }
    if (pluginId === 'agent-management') {
      if (req.action === 'session.capture.sources') return { sources: options.agentSources ?? [] }
      throw new Error(`unexpected agent-management action: ${String(req.action)}`)
    }
    throw new Error(`unexpected client plugin call: ${pluginId}:${String(req.action)}`)
  }
  return bridge
}

async function ingestLegacySessionOverHttp(
  hostUrl: string,
  accessToken: string,
  input: {
    sessionId: string
    title: string
    repositoryIdentities: string[]
    snapshotPayload: Record<string, unknown>
  },
  assertEqual: (actual: unknown, expected: unknown, message?: string) => void,
  assertOk: (value: unknown, message?: string) => void,
): Promise<{ digest: string; bytes: Buffer }> {
  const bytes = Buffer.from(JSON.stringify(input.snapshotPayload), 'utf8')
  const digest = sha256Hex(bytes)
  const call = async (body: Record<string, unknown>) => {
    const response = await fetch(`${hostUrl}/business/data-platform-server/call`, {
      method: 'POST',
      headers: { authorization: `Bearer ${accessToken}`, 'content-type': 'application/json' },
      body: JSON.stringify({ input: body }),
    })
    const parsed = await response.json() as Record<string, unknown>
    assertEqual(response.status, 200, JSON.stringify(parsed))
    return parsed
  }
  const begun = await call({
    action: 'object.begin',
    objects: [{ sha256: digest, sizeBytes: bytes.length, channel: 'session' }],
  }) as { items: Array<{ status: string; uploadId?: string; ticket?: { url: string; method: string; headers: Record<string, string>; successStatuses: number[] } }> }
  const item = begun.items[0]!
  if (item.status === 'ticket') {
    const upload = await fetch(item.ticket!.url, {
      method: item.ticket!.method,
      headers: item.ticket!.headers,
      body: bytes,
    })
    assertOk(item.ticket!.successStatuses.includes(upload.status), `upload status ${upload.status}`)
    await upload.body?.cancel()
    const verified = await call({
      action: 'object.verify',
      items: [{ sha256: digest, uploadId: item.uploadId }],
    }) as { items: Array<{ status: string }> }
    assertEqual(verified.items[0]?.status, 'verified')
  }
  const stored = await call({
    action: 'session.put',
    schema: 'session/1.0',
    sessionId: input.sessionId,
    generation: 0,
    sequence: 1,
    contentHash: digest,
    snapshot: { sha256: digest, size: bytes.length },
    turns: [{ turnNumber: 1, turnId: 'turn-1', durationMs: 120, endReason: 'completed' }],
    meta: {
      schemaVersion: 1,
      title: input.title,
      turnCount: 1,
      messageCount: 2,
      totalTokens: 256,
      createdAt: '2026-10-19T08:00:00Z',
      updatedAt: '2026-10-19T08:05:00Z',
      repositoryIdentities: input.repositoryIdentities,
    },
  }) as { outcome: string }
  assertEqual(stored.outcome, 'stored')
  return { digest, bytes }
}

const codeLines = (prefix: string, count: number): string[] =>
  Array.from({ length: count }, (_, index) => `export const ${prefix}${index} = computeValue(${index}, ${index + 1})`)

flowTest('S5 boundary: AI code adoption, PR attribution, client/CLI dispatch, authorization isolation and gitAi contracts', {
  category: 'business',
  timeout: 120_000,
}, async flow => {
  const root = await mkdtemp(join(realpathSync(tmpdir()), 'dp-boundary-s5-'))
  const db = await createIsolatedDatabase()
  const records: TelemetryRecord[] = []
  let host: Awaited<ReturnType<typeof createBusinessHost>> | undefined
  let stubScm: Awaited<ReturnType<typeof startStubCodeHub>> | undefined
  let dpClient: Awaited<ReturnType<typeof startRealDataPlatformClient>> | undefined
  let caClient: Awaited<ReturnType<typeof startRealCodeAttributionClient>> | undefined

  const witness = bindObservedOperation(flow, () => records, {
    name: 'code-attribution.server.attribution.locate',
    componentId: 'code-attribution-server',
    terminal: 'ok',
    parentOperations: [
      { name: 'service.http.request', componentId: 'teams-business-host' },
      { name: 'business.request', componentId: 'code-attribution-server' },
      { name: 'service.business.call', componentId: 'code-attribution-server' },
    ],
    checkpoints: {
      attributed: { event: 'operation.completed', attributes: { name: 'code-attribution.server.attribution.locate' } },
    },
  })

  try {
    await witness.checkpoint('attributed', async (a: Assertions) => {
      const repoDir = join(root, 'repo')
      const linesA = codeLines('alpha', 12)
      const linesB = codeLines('beta', 12)
      const linesC = codeLines('gamma', 12)
      const gitRepo = await initTempGitRepository(
        repoDir,
        'src/a.ts',
        linesA,
        `https://${REPOSITORY_HOST}/${REPOSITORY_PATH}.git`,
      )
      const commitSha2 = '2'.repeat(40)
      const commitSha3 = '3'.repeat(40)

      stubScm = await startStubCodeHub([
        {
          number: 7,
          title: 'Commit attributed MR',
          state: 'merged',
          mergedAt: '2026-10-20T08:00:00+08:00',
          updatedAt: '2026-10-20T08:00:00+08:00',
          headSha: gitRepo.commitSha,
          commits: [gitRepo.commitSha],
          files: [{ path: 'src/a.ts', lines: linesA }],
        },
        {
          number: 8,
          title: 'Local association MR',
          state: 'merged',
          mergedAt: '2026-10-20T09:00:00+08:00',
          updatedAt: '2026-10-20T09:00:00+08:00',
          headSha: commitSha2,
          commits: [commitSha2],
          files: [{ path: 'src/b.ts', lines: linesB }],
        },
        {
          number: 9,
          title: 'Client associate MR',
          state: 'merged',
          mergedAt: '2026-10-20T10:00:00+08:00',
          updatedAt: '2026-10-20T10:00:00+08:00',
          headSha: commitSha3,
          commits: [commitSha3],
          files: [{ path: 'src/c.ts', lines: linesC }],
        },
      ])

      const connectionsFile = join(root, 'scm-connections.json')
      await writeFile(connectionsFile, JSON.stringify([{
        id: 'conn-1',
        provider: 'codehub',
        api_url: stubScm.origin,
        token: 'stub-token',
        repository_hosts: [REPOSITORY_HOST],
        requests_per_second: 50,
        sync_window_days: 90,
      }]), 'utf8')

      host = await createBusinessHost({
        dataDir: join(root, 'service'),
        publicKey: dataAccessTestKeys.publicKey,
        token: 'management-secret',
        callToken: 'service-secret',
        authorizerComponentId: 'account-access-server',
        pg: { url: db.pgUrl, maxConnections: 8 },
        recordTelemetry: record => records.push(record),
        pluginSecrets: { 'code-attribution-server': { scmConnectionsFile: connectionsFile } },
        objectStorage: {
          schemaVersion: 1,
          stores: { local: { provider: 'fs', root: join(root, 'objects'), basePrefix: 's5/' } },
          bindings: {
            'account-access-server': { store: 'local', permissions: ['upload', 'download', 'stat', 'delete'], maxUploadBytes: 2 * 1024 * 1024, maxAccessTtlSeconds: 60 },
            'data-platform-server': { store: 'local', permissions: ['upload', 'download', 'stat'], maxUploadBytes: 256 * 1024 * 1024, maxAccessTtlSeconds: 300 },
          },
        },
      })

      await applyCoreServerPlugins(host.url, 'management-secret', join(root, 'artifacts'), (actual, expected, msg) => a.equal(actual, expected, msg))

      const httpCall = async (componentId: string, input: Record<string, unknown>, token?: string, injectTrace = false) => {
        const headers: Record<string, string> = {
          'content-type': 'application/json',
          ...(token ? { authorization: `Bearer ${token}` } : {}),
        }
        if (injectTrace) traceHeaders(headers)
        const response = await fetch(`${host!.url}/business/${componentId}/call`, {
          method: 'POST',
          headers,
          body: JSON.stringify({ input }),
        })
        return { status: response.status, body: await response.json() as Record<string, unknown> }
      }
      const httpOk = async (componentId: string, input: Record<string, unknown>, token?: string, injectTrace = false) => {
        const res = await httpCall(componentId, input, token, injectTrace)
        a.equal(res.status, 200, JSON.stringify(res.body))
        return res.body
      }

      const owner = await httpOk('account-access-server', { action: 'register', username: 'attr-owner', password: 'owner-password-1' }) as { userId: string; accessToken: string }
      const outsider = await httpOk('account-access-server', { action: 'register', username: 'attr-outsider', password: 'outsider-password-1' }) as { userId: string; accessToken: string }

      for (const removedAction of ['attribution.list', 'repository.put', 'adoption.put', 'commit.put', 'gitAi.installer']) {
        const rejected = await httpCall('data-platform-server', { action: removedAction }, owner.accessToken)
        a.equal(rejected.status, 400, `data-platform-server must reject removed action ${removedAction}`)
        a.match(String(rejected.body.error ?? ''), /unknown action/)
      }

      const unauthActions: Array<Record<string, unknown>> = [
        { action: 'adoptions.list' },
        { action: 'attribution.list' },
        { action: 'attribution.get', repositoryKey: REPOSITORY_KEY, number: 7 },
        { action: 'attribution.locate', url: `https://${REPOSITORY_HOST}/${REPOSITORY_PATH}/merge_requests/7` },
        { action: 'attribution.diff', repositoryKey: REPOSITORY_KEY, number: 7, path: 'src/a.ts', mode: 'added' },
        { action: 'attribution.blocks', repositoryKey: REPOSITORY_KEY, number: 7 },
        { action: 'attribution.calibrationSamples' },
        { action: 'similarityCalibration.put', algorithmVersion: 1, thresholdGrid: [{ coverageAccept: 0.6, tp: 1, fp: 0, fn: 0, tn: 1 }], samples: { mrs: 1, sessions: 1, blocks: 1, positives: 1, negatives: 1 }, observedAt: '2026-10-20T08:00:00Z' },
        { action: 'stats.attribution', from: '2026-01-01T00:00:00Z', to: '2027-01-01T00:00:00Z' },
        { action: 'gitAi.installer', platform: 'linux' },
      ]
      for (const payload of unauthActions) {
        const denied = await httpCall('code-attribution-server', payload)
        a.equal(denied.status, 401, `expected 401 for unauthenticated ${String(payload.action)}`)
      }

      const ownerSessionId = 's5-owner-session-1'
      await ingestLegacySessionOverHttp(
        host.url,
        owner.accessToken,
        {
          sessionId: ownerSessionId,
          title: 'Owner AI coding session',
          repositoryIdentities: [gitRepo.repositoryIdentity],
          snapshotPayload: { meta: { session_id: ownerSessionId }, state: { messages: [{ role: 'user', text: 'implement alpha' }] } },
        },
        (actual, expected, msg) => a.equal(actual, expected, msg),
        (value, msg) => a.ok(value, msg),
      )

      const repoPut = await httpOk('code-attribution-server', {
        action: 'repository.put',
        schema: 'repository/1.0',
        repositoryIdentity: gitRepo.repositoryIdentity,
        remote: { host: REPOSITORY_HOST, path: REPOSITORY_PATH, urlKind: 'https' },
        remoteDigest: sha256Hex(`${REPOSITORY_HOST}/${REPOSITORY_PATH}`),
        observedAt: '2026-10-19T08:00:00Z',
      }, owner.accessToken)
      a.equal(repoPut.outcome, 'stored')
      a.equal(repoPut.resolution, 'resolved')
      a.equal(repoPut.repositoryKey, REPOSITORY_KEY)

      const outsiderOverwriteOwnerRepo = await httpCall('code-attribution-server', {
        action: 'repository.put',
        schema: 'repository/1.0',
        repositoryIdentity: gitRepo.repositoryIdentity,
        remote: { host: REPOSITORY_HOST, path: REPOSITORY_PATH, urlKind: 'https' },
        remoteDigest: sha256Hex(`${REPOSITORY_HOST}/${REPOSITORY_PATH}`),
        observedAt: '2026-10-19T08:01:00Z',
      }, outsider.accessToken)
      a.equal(outsiderOverwriteOwnerRepo.status, 403)
      a.match(String(outsiderOverwriteOwnerRepo.body.error ?? ''), /repository_identity_owned_by_another_user/)

      const adoptionPut = await httpOk('code-attribution-server', {
        action: 'adoption.put',
        schema: 'adoption-evidence/1.0',
        repositoryIdentity: gitRepo.repositoryIdentity,
        commit: { sha: gitRepo.commitSha, treeSha: gitRepo.treeSha },
        observedAt: '2026-10-19T08:05:00Z',
        digest: sha256Hex(`adoption:${gitRepo.commitSha}`),
        items: [{
          path: 'src/a.ts',
          sessionId: ownerSessionId,
          turnId: 'turn-1',
          toolCallId: 'call-1',
          operation: 'create',
          match: 'file_exact',
          evidenceQuality: 'exact',
          adoptedLines: 12,
          diffAddedLines: 12,
          adoptedRanges: [[1, 12]],
          contentHash: sha256Hex(linesA.join('\n')),
          stagedBlobSha: 'd'.repeat(40),
        }],
        totals: { matchedFiles: 1, adoptedLines: 12, unmatchedStagedFiles: 0 },
      }, owner.accessToken)
      a.equal(adoptionPut.outcome, 'stored')
      a.equal(adoptionPut.items, 1)
      a.equal(adoptionPut.adoptedLines, 12)

      const commitPut = await httpOk('code-attribution-server', {
        action: 'commit.put',
        schema: 'commit/2.0',
        repositoryIdentity: gitRepo.repositoryIdentity,
        commit: { sha: gitRepo.commitSha, treeSha: gitRepo.treeSha },
        author: { name: 'Boundary Test', email: 'boundary@example.test', at: '2026-10-19T08:04:00Z' },
        committer: { name: 'Boundary Test', email: 'boundary@example.test', at: '2026-10-19T08:04:00Z' },
        observation: { outcome: 'matched', candidatesChecked: 1, changedPaths: 1 },
        evidenceOrigin: 'live',
        timeBasis: 'reflog',
        observedAt: '2026-10-19T08:05:00Z',
      }, owner.accessToken)
      a.equal(commitPut.outcome, 'stored')
      a.equal(commitPut.observed, true)

      const mr7Url = `https://${REPOSITORY_HOST}/${REPOSITORY_PATH}/merge_requests/7`
      const locatedMr7 = await witness.run(() =>
        httpOk('code-attribution-server', { action: 'attribution.locate', url: mr7Url }, owner.accessToken, true),
      ) as unknown as AttributionDetailResult & { repositoryKey: string; number: number }
      a.equal(locatedMr7.repositoryKey, REPOSITORY_KEY)
      a.equal(locatedMr7.number, 7)
      a.equal(locatedMr7.run.verdict, 'caused')
      a.equal(locatedMr7.run.attributedAddedLines, 12)
      a.equal(locatedMr7.run.totalAddedLines, 12)
      a.equal(locatedMr7.run.sourceOfTruth, 'commit')
      a.equal(locatedMr7.precondition.hasCommitClaim, true)
      a.equal(locatedMr7.precondition.eligible, false)
      a.equal(locatedMr7.sessions.mine.length, 1)
      a.equal(locatedMr7.sessions.mine[0]!.sessionId, ownerSessionId)

      const listHttp = await httpOk('code-attribution-server', { action: 'attribution.list', repositoryKey: REPOSITORY_KEY }, owner.accessToken) as unknown as AttributionListResult
      a.equal(listHttp.items.length, 1)
      a.equal(listHttp.items[0]!.number, 7)
      a.equal(listHttp.items[0]!.verdict, 'caused')
      a.equal(listHttp.items[0]!.sessionCount, 1)
      a.deepEqual(listHttp.repositoryAuthority, ['conn-1'])

      const getHttp = await httpOk('code-attribution-server', { action: 'attribution.get', repositoryKey: REPOSITORY_KEY, number: 7 }, owner.accessToken) as unknown as AttributionDetailResult
      a.equal(getHttp.run.verdict, 'caused')
      a.equal(getHttp.files.length, 1)
      a.equal(getHttp.files[0]!.path, 'src/a.ts')
      a.equal(getHttp.files[0]!.attributedLines, 12)

      const diffHttp = await httpOk('code-attribution-server', {
        action: 'attribution.diff',
        repositoryKey: REPOSITORY_KEY,
        number: 7,
        path: 'src/a.ts',
        mode: 'added',
      }, owner.accessToken) as unknown as DiffPageResult
      a.equal(diffHttp.eof, true)
      a.equal(diffHttp.claims.length, 12)
      a.equal(diffHttp.claims[0]!.sessionId, ownerSessionId)
      a.equal(diffHttp.claims[0]!.source, 'commit')

      const blocksBeforeCal = await httpCall('code-attribution-server', {
        action: 'attribution.blocks',
        repositoryKey: REPOSITORY_KEY,
        number: 7,
      }, owner.accessToken)
      a.equal(blocksBeforeCal.status, 400)
      a.match(String(blocksBeforeCal.body.error ?? ''), /similarity_uncalibrated/)

      const blocksCalibrationBeforeCal = await httpOk('code-attribution-server', {
        action: 'attribution.blocks',
        repositoryKey: REPOSITORY_KEY,
        number: 7,
        purpose: 'calibration',
      }, owner.accessToken) as { eof: boolean; blocks: Array<{ path: string; newLine: number; text: string }> }
      a.equal(blocksCalibrationBeforeCal.eof, true)
      a.equal(blocksCalibrationBeforeCal.blocks.length, 12)
      a.equal(blocksCalibrationBeforeCal.blocks[0]!.path, 'src/a.ts')

      const samplesOwner = await httpOk('code-attribution-server', { action: 'attribution.calibrationSamples', limit: 10 }, owner.accessToken) as {
        similarityPolicy: { state: string }
        items: Array<{ repositoryKey: string; number: number; sessionIds: string[] }>
      }
      a.equal(samplesOwner.similarityPolicy.state, 'uncalibrated')
      a.equal(samplesOwner.items.length, 1)
      a.equal(samplesOwner.items[0]!.number, 7)
      a.deepEqual(samplesOwner.items[0]!.sessionIds, [ownerSessionId])

      const sessionsRoot = join(root, 'client-sessions')
      await mkdir(sessionsRoot, { recursive: true })
      dpClient = await startRealDataPlatformClient(join(root, 'dp-client-data'), { businessUrl: host.url })
      caClient = await startRealCodeAttributionClient(join(root, 'ca-client-data'), { businessUrl: host.url })
      const ownerCallPlugin = createHostBridgedCallPlugin(host.url, owner.userId, owner.accessToken, {
        dataPlatform: dpClient.service,
      })

      await dpClient.service.call({ action: 'consent.set', enabled: true }, ownerCallPlugin)
      await dpClient.service.call({ action: 'collection.configure', sessionsRoot, repositoryPath: repoDir }, ownerCallPlugin)

      const preCalibrate = await caClient.service.call({ action: 'attribution.calibrate', limit: 5 }, ownerCallPlugin) as CalibrationResult
      a.equal(preCalibrate.outcome, 'nothing-to-do')
      a.equal(preCalibrate.state, 'uncalibrated')

      const calibrationPut = await httpOk('code-attribution-server', {
        action: 'similarityCalibration.put',
        algorithmVersion: 1,
        thresholdGrid: [
          { coverageAccept: 0.4, tp: 200, fp: 40, fn: 0, tn: 1960 },
          { coverageAccept: 0.6, tp: 200, fp: 2, fn: 0, tn: 1998 },
        ],
        samples: { mrs: 10, sessions: 10, blocks: 2200, positives: 200, negatives: 2000 },
        observedAt: '2026-10-20T08:30:00Z',
      }, owner.accessToken) as { outcome: string; state: string; contributors: number; thresholdSetId: string | null }
      a.equal(calibrationPut.outcome, 'stored')
      a.equal(calibrationPut.state, 'calibrated')
      a.equal(calibrationPut.contributors, 1)
      a.ok(typeof calibrationPut.thresholdSetId === 'string' && calibrationPut.thresholdSetId.length > 0)
      const thresholdSetId = calibrationPut.thresholdSetId!

      const blocksAfterCal = await httpOk('code-attribution-server', {
        action: 'attribution.blocks',
        repositoryKey: REPOSITORY_KEY,
        number: 7,
      }, owner.accessToken) as { eof: boolean; blocks: Array<{ path: string; newLine: number; text: string }> }
      a.equal(blocksAfterCal.eof, true)
      a.equal(blocksAfterCal.blocks.length, 12)
      a.equal(blocksAfterCal.blocks[0]!.path, 'src/a.ts')

      const mr8Url = `https://${REPOSITORY_HOST}/${REPOSITORY_PATH}/merge_requests/8`
      const locatedMr8 = await httpOk('code-attribution-server', { action: 'attribution.locate', url: mr8Url }, owner.accessToken) as unknown as AttributionDetailResult
      a.equal(locatedMr8.run.verdict, 'undetermined')
      a.equal(locatedMr8.precondition.eligible, true)
      a.equal(locatedMr8.similarityPolicy.state, 'calibrated')

      const blocksCalibrationOnMr8 = await httpCall('code-attribution-server', {
        action: 'attribution.blocks',
        repositoryKey: REPOSITORY_KEY,
        number: 8,
        purpose: 'calibration',
      }, owner.accessToken)
      a.equal(blocksCalibrationOnMr8.status, 400)
      a.match(String(blocksCalibrationOnMr8.body.error ?? ''), /calibration_sample_required/)

      const localAssocPut = await httpOk('code-attribution-server', {
        action: 'localAssociations.put',
        repositoryKey: REPOSITORY_KEY,
        number: 8,
        headSha: locatedMr8.pullRequest.headSha,
        changesDigest: locatedMr8.pullRequest.changesDigest,
        algorithmVersion: 1,
        thresholdSetId,
        source: 'local_session',
        producer: { clientVersion: '1.0.0-boundary', pluginVersion: '1.0.0-boundary' },
        associations: [{
          sessionId: ownerSessionId,
          turnId: 'turn-1',
          path: 'src/b.ts',
          operation: 'create',
          mrRanges: [[1, 12]],
          mrLines: 12,
          sessionBlock: { path: 'src/b.ts', lineStart: 1, lineEnd: 12, scope: 'changed_lines' },
          coverage: 1,
          sharedGrams: 10,
          mrGrams: 10,
          sessionGrams: 10,
          band: 'accepted',
        }],
        summary: {
          sessions: 1,
          paths: 1,
          lines: 12,
          bands: { accepted: 1, weak: 0, rejected: 0, ambiguous: 0, tooShort: 0 },
          coverageHistogram: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1],
        },
        observedAt: '2026-10-20T09:10:00Z',
      }, owner.accessToken)
      a.equal(localAssocPut.outcome, 'stored')
      a.equal(localAssocPut.verdict, 'caused')
      a.equal(localAssocPut.source, 'local_session')

      const conflictOnMr7 = await httpCall('code-attribution-server', {
        action: 'localAssociations.put',
        repositoryKey: REPOSITORY_KEY,
        number: 7,
        headSha: locatedMr7.pullRequest.headSha,
        changesDigest: locatedMr7.pullRequest.changesDigest,
        algorithmVersion: 1,
        thresholdSetId,
        source: 'local_session',
        producer: { clientVersion: '1.0.0-boundary', pluginVersion: '1.0.0-boundary' },
        associations: [{
          sessionId: ownerSessionId,
          path: 'src/a.ts',
          mrRanges: [[1, 12]],
          mrLines: 12,
          sessionBlock: { path: 'src/a.ts', lineStart: 1, lineEnd: 12, scope: 'changed_lines' },
          coverage: 1,
          sharedGrams: 10,
          mrGrams: 10,
          sessionGrams: 10,
          band: 'accepted',
        }],
        summary: {
          sessions: 1,
          paths: 1,
          lines: 12,
          bands: { accepted: 1 },
          coverageHistogram: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1],
        },
        observedAt: '2026-10-20T09:15:00Z',
      }, owner.accessToken)
      a.equal(conflictOnMr7.status, 409)
      a.match(String(conflictOnMr7.body.error ?? ''), /commit_judgment_exists/)

      const statsHttp = await httpOk('code-attribution-server', {
        action: 'stats.attribution',
        from: '2020-01-01T00:00:00Z',
        to: '2030-01-01T00:00:00Z',
      }, owner.accessToken) as { items: Array<{ mrs: number; caused: number; commitLines: number; localLines: number; localMrs: number }> }
      a.equal(statsHttp.items.length, 1)
      a.equal(statsHttp.items[0]!.mrs, 2)
      a.equal(statsHttp.items[0]!.caused, 2)
      a.equal(statsHttp.items[0]!.commitLines, 12)
      a.equal(statsHttp.items[0]!.localLines, 12)
      a.equal(statsHttp.items[0]!.localMrs, 1)

      const clientList = await caClient.service.call({ action: 'attribution.list', repositoryKey: REPOSITORY_KEY }, ownerCallPlugin) as AttributionListResult
      a.equal(clientList.items.length, 2)
      a.deepEqual(clientList.items.map(item => item.number).sort((x, y) => x - y), [7, 8])

      const clientLocate = await caClient.service.call({ action: 'attribution.locate', url: mr7Url }, ownerCallPlugin) as AttributionDetailResult & { repositoryKey: string; number: number }
      a.equal(clientLocate.repositoryKey, REPOSITORY_KEY)
      a.equal(clientLocate.number, 7)
      a.equal(clientLocate.run.verdict, 'caused')

      const clientCommit = await caClient.service.call({ action: 'attribution.commit', repository: repoDir, sha: gitRepo.commitSha }, ownerCallPlugin) as { outcome: string; sha: string; repository: string }
      a.equal(clientCommit.outcome, 'no_candidates')
      a.equal(clientCommit.sha, gitRepo.commitSha)
      a.equal(clientCommit.repository, gitRepo.repositoryIdentity)

      const mr9Url = `https://${REPOSITORY_HOST}/${REPOSITORY_PATH}/merge_requests/9`
      const clientAssociate = await caClient.service.call({ action: 'attribution.associate', url: mr9Url }, ownerCallPlugin) as AssociateOutcome
      a.equal(clientAssociate.outcome, 'cancelled')
      if (clientAssociate.outcome === 'cancelled') {
        a.equal(clientAssociate.repositoryKey, REPOSITORY_KEY)
        a.equal(clientAssociate.number, 9)
      }

      const calSessionDir = join(sessionsRoot, ownerSessionId)
      const calMutationsDir = join(calSessionDir, 'mutations')
      const contentA = `${linesA.join('\n')}\n`
      const contentAHash = sha256Hex(contentA)
      await mkdir(calMutationsDir, { recursive: true })
      await writeFile(join(calMutationsDir, contentAHash), contentA, 'utf8')
      await writeFile(join(calSessionDir, 'session.json'), JSON.stringify({
        meta: { session_id: ownerSessionId, schema_version: 1, title: 'Owner AI coding session', primary_cwd: repoDir },
        state: {
          turn_counter: 1,
          messages: [{ role: 'user', contents: [{ type: 'text', text: 'implement alpha' }] }],
          chrys_mutations: {
            turns: [{
              turn_id: 1,
              mutations: [{
                path: join(repoDir, 'src/a.ts'),
                operation: 'create',
                source: 'write_file',
                after_hash: contentAHash,
                t_end: Date.now() - 60_000,
              }],
            }],
          },
        },
      }), 'utf8')

      const clientCalibrate = await caClient.service.call({ action: 'attribution.calibrate', limit: 5 }, ownerCallPlugin) as CalibrationResult
      a.equal(clientCalibrate.outcome, 'reported')
      a.equal(clientCalibrate.samples, 1)
      a.equal(clientCalibrate.state, 'calibrated')
      a.equal(clientCalibrate.contributors, 1)

      const cliList = await caClient.service.call({ action: 'attribution.list', values: { 'repository-key': REPOSITORY_KEY, verdict: 'caused', limit: 10 } }, ownerCallPlugin) as { status: string; value: AttributionListResult }
      a.equal(cliList.status, 'ok')
      a.equal(cliList.value.items.length, 2)

      const cliGet = await caClient.service.call({ action: 'attribution.get', values: { 'repository-key': REPOSITORY_KEY, number: 7 } }, ownerCallPlugin) as { status: string; value: AttributionDetailResult }
      a.equal(cliGet.status, 'ok')
      a.equal(cliGet.value.run.verdict, 'caused')

      const cliLocate = await caClient.service.call({ action: 'attribution.locate', values: { url: mr7Url } }, ownerCallPlugin) as { status: string; value: AttributionDetailResult & { number: number } }
      a.equal(cliLocate.status, 'ok')
      a.equal(cliLocate.value.number, 7)

      const cliDiff = await caClient.service.call({ action: 'attribution.diff', values: { 'repository-key': REPOSITORY_KEY, number: 7, path: 'src/a.ts', mode: 'added' } }, ownerCallPlugin) as { status: string; value: DiffPageResult }
      a.equal(cliDiff.status, 'ok')
      a.equal(cliDiff.value.eof, true)
      a.equal(cliDiff.value.claims.length, 12)

      const cliInvalidDiff = await caClient.service.call({ action: 'attribution.diff', values: { 'repository-key': REPOSITORY_KEY, number: 7, path: 'src/a.ts', mode: 'invalid-mode' } }, ownerCallPlugin) as { status: string; error?: { code: string } }
      a.equal(cliInvalidDiff.status, 'rejected')
      a.equal(cliInvalidDiff.error?.code, 'invalid-input')

      const outsiderDiff = await httpCall('code-attribution-server', {
        action: 'attribution.diff',
        repositoryKey: REPOSITORY_KEY,
        number: 7,
        path: 'src/a.ts',
        mode: 'added',
      }, outsider.accessToken)
      a.equal(outsiderDiff.status, 403)
      a.match(String(outsiderDiff.body.error ?? ''), /content_forbidden/)

      const outsiderBlocks = await httpCall('code-attribution-server', {
        action: 'attribution.blocks',
        repositoryKey: REPOSITORY_KEY,
        number: 7,
      }, outsider.accessToken)
      a.equal(outsiderBlocks.status, 403)
      a.match(String(outsiderBlocks.body.error ?? ''), /content_forbidden/)

      const outsiderSamples = await httpOk('code-attribution-server', { action: 'attribution.calibrationSamples', limit: 10 }, outsider.accessToken) as { items: unknown[] }
      a.equal(outsiderSamples.items.length, 0)

      const locatedMr9 = await httpOk('code-attribution-server', { action: 'attribution.locate', url: mr9Url }, owner.accessToken) as unknown as AttributionDetailResult
      const outsiderLocalAssoc = await httpCall('code-attribution-server', {
        action: 'localAssociations.put',
        repositoryKey: REPOSITORY_KEY,
        number: 9,
        headSha: locatedMr9.pullRequest.headSha,
        changesDigest: locatedMr9.pullRequest.changesDigest,
        algorithmVersion: 1,
        thresholdSetId,
        source: 'local_session',
        producer: { clientVersion: '1.0.0-boundary', pluginVersion: '1.0.0-boundary' },
        associations: [{
          sessionId: ownerSessionId,
          path: 'src/c.ts',
          mrRanges: [[1, 12]],
          mrLines: 12,
          sessionBlock: { path: 'src/c.ts', lineStart: 1, lineEnd: 12, scope: 'changed_lines' },
          coverage: 1,
          sharedGrams: 10,
          mrGrams: 10,
          sessionGrams: 10,
          band: 'accepted',
        }],
        summary: {
          sessions: 1,
          paths: 1,
          lines: 12,
          bands: { accepted: 1 },
          coverageHistogram: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1],
        },
        observedAt: '2026-10-20T10:15:00Z',
      }, outsider.accessToken)
      a.equal(outsiderLocalAssoc.status, 400)
      a.match(String(outsiderLocalAssoc.body.error ?? ''), /不属于调用者/)

      const outsiderList = await httpOk('code-attribution-server', { action: 'attribution.list', repositoryKey: REPOSITORY_KEY }, outsider.accessToken) as unknown as AttributionListResult
      a.deepEqual(outsiderList.items, [])

      const outsiderStats = await httpOk('code-attribution-server', {
        action: 'stats.attribution',
        from: '2020-01-01T00:00:00Z',
        to: '2030-01-01T00:00:00Z',
      }, outsider.accessToken) as { items: unknown[] }
      a.deepEqual(outsiderStats.items, [])

      const outsiderAdoptions = await httpOk('code-attribution-server', { action: 'adoptions.list', limit: 20 }, outsider.accessToken) as { items: unknown[] }
      a.deepEqual(outsiderAdoptions.items, [])

      const outsiderGet = await httpCall('code-attribution-server', { action: 'attribution.get', repositoryKey: REPOSITORY_KEY, number: 7 }, outsider.accessToken)
      a.equal(outsiderGet.status, 403)
      a.match(String(outsiderGet.body.error ?? ''), /content_forbidden/)

      const outsiderCalibration = await httpCall('code-attribution-server', {
        action: 'similarityCalibration.put',
        algorithmVersion: 1,
        thresholdGrid: [{ coverageAccept: 0.6, tp: 1, fp: 0, fn: 0, tn: 1 }],
        samples: { mrs: 1, sessions: 1, blocks: 2, positives: 1, negatives: 1 },
        observedAt: '2026-10-20T10:20:00Z',
      }, outsider.accessToken)
      a.equal(outsiderCalibration.status, 403)
      a.match(String(outsiderCalibration.body.error ?? ''), /calibration_forbidden/)

      const outsiderSpoofRepo = await httpOk('code-attribution-server', {
        action: 'repository.put',
        schema: 'repository/1.0',
        repositoryIdentity: sha256Hex('outsider-synthetic-local-repo'),
        remote: { host: REPOSITORY_HOST, path: REPOSITORY_PATH, urlKind: 'https' },
        remoteDigest: sha256Hex(`${REPOSITORY_HOST}/${REPOSITORY_PATH}`),
        observedAt: '2026-10-20T10:25:00Z',
      }, outsider.accessToken)
      a.equal(outsiderSpoofRepo.repositoryKey, REPOSITORY_KEY)

      const outsiderGetAfterSelfRegister = await httpCall('code-attribution-server', {
        action: 'attribution.get',
        repositoryKey: REPOSITORY_KEY,
        number: 7,
      }, outsider.accessToken)
      a.equal(outsiderGetAfterSelfRegister.status, 403)
      a.match(String(outsiderGetAfterSelfRegister.body.error ?? ''), /content_forbidden/)

      const outsiderDiffAfterSelfRegister = await httpCall('code-attribution-server', {
        action: 'attribution.diff',
        repositoryKey: REPOSITORY_KEY,
        number: 7,
        path: 'src/a.ts',
        mode: 'added',
      }, outsider.accessToken)
      a.equal(outsiderDiffAfterSelfRegister.status, 403)
      a.match(String(outsiderDiffAfterSelfRegister.body.error ?? ''), /content_forbidden/)

      const outsiderBlocksAfterSelfRegister = await httpCall('code-attribution-server', {
        action: 'attribution.blocks',
        repositoryKey: REPOSITORY_KEY,
        number: 7,
      }, outsider.accessToken)
      a.equal(outsiderBlocksAfterSelfRegister.status, 403)
      a.match(String(outsiderBlocksAfterSelfRegister.body.error ?? ''), /content_forbidden/)

      const outsiderListAfterSelfRegister = await httpOk('code-attribution-server', { action: 'attribution.list', repositoryKey: REPOSITORY_KEY }, outsider.accessToken) as unknown as AttributionListResult
      a.deepEqual(outsiderListAfterSelfRegister.items, [])

      const outsiderCalAfterSelfRegister = await httpCall('code-attribution-server', {
        action: 'similarityCalibration.put',
        algorithmVersion: 1,
        thresholdGrid: [{ coverageAccept: 0.6, tp: 1, fp: 0, fn: 0, tn: 1 }],
        samples: { mrs: 1, sessions: 1, blocks: 2, positives: 1, negatives: 1 },
        observedAt: '2026-10-20T10:26:00Z',
      }, outsider.accessToken)
      a.equal(outsiderCalAfterSelfRegister.status, 403)
      a.match(String(outsiderCalAfterSelfRegister.body.error ?? ''), /calibration_forbidden/)

      const badPlatform = await httpCall('code-attribution-server', { action: 'gitAi.installer', platform: 'freebsd' }, owner.accessToken)
      a.equal(badPlatform.status, 400)
      const defaultInstaller = await httpOk('code-attribution-server', { action: 'gitAi.installer', platform: 'linux' }, owner.accessToken)
      a.equal(defaultInstaller.profile, 'external')
      a.equal(defaultInstaller.available, true)
      a.equal(defaultInstaller.scriptUrl, 'https://usegitai.com/install.sh')

      const configureServer = async (values: Record<string, string>) => {
        const res = await fetch(`${host!.url}/components/code-attribution-server/configure`, {
          method: 'POST',
          headers: { authorization: 'Bearer management-secret', 'content-type': 'application/json' },
          body: JSON.stringify({ values }),
        })
        a.equal(res.status, 200, await res.text())
      }
      await configureServer({ gitAiInstallProfile: 'internal' })
      const internalMissing = await httpOk('code-attribution-server', { action: 'gitAi.installer', platform: 'linux' }, owner.accessToken)
      a.equal(internalMissing.profile, 'internal')
      a.equal(internalMissing.available, false)
      a.match(String(internalMissing.detail ?? ''), /ICODE_CODE_ATTRIBUTION_GIT_AI_INSTALL_SCRIPT_URL_LINUX/)

      await configureServer({
        gitAiInstallProfile: 'internal',
        gitAiInstallScriptUrlLinux: 'http://insecure.example.test/install.sh',
      })
      const insecureUrl = await httpOk('code-attribution-server', { action: 'gitAi.installer', platform: 'linux' }, owner.accessToken)
      a.equal(insecureUrl.available, false)
      a.ok(typeof insecureUrl.detail === 'string' && insecureUrl.detail.length > 0)

      await configureServer({
        gitAiInstallProfile: 'internal',
        gitAiInstallScriptUrlLinux: 'https://intranet.example.test/git-ai/install.sh',
      })
      const internalReady = await httpOk('code-attribution-server', { action: 'gitAi.installer', platform: 'linux' }, owner.accessToken)
      a.equal(internalReady.profile, 'internal')
      a.equal(internalReady.available, true)
      a.equal(internalReady.scriptUrl, 'https://intranet.example.test/git-ai/install.sh')

      const inspectNoChannel = await caClient.service.call({ action: 'gitAi.inspect', refresh: true }) as GitAiInspection
      a.ok(inspectNoChannel.state === 'installed' || inspectNoChannel.state === 'missing')
      a.equal(inspectNoChannel.install.available, false)
      a.match(inspectNoChannel.install.detail ?? '', /hostApi 5/)
      a.equal(inspectNoChannel.hooks.state, 'unavailable')
      a.ok(typeof inspectNoChannel.hooks.detail === 'string' && inspectNoChannel.hooks.detail.length > 0)

      const inspectBridged = await caClient.service.call({ action: 'gitAi.inspect', refresh: true }, ownerCallPlugin) as GitAiInspection
      a.ok(inspectBridged.state === 'installed' || inspectBridged.state === 'missing')
      a.equal(inspectBridged.install.profile, 'internal')
      a.equal(inspectBridged.install.available, true)
      a.equal(inspectBridged.install.scriptUrl, 'https://intranet.example.test/git-ai/install.sh')
      a.equal(inspectBridged.hooks.state, 'unconfigured')
      a.ok(typeof inspectBridged.hooks.detail === 'string' && inspectBridged.hooks.detail.length > 0)
    })
  } finally {
    await caClient?.dispose()
    await dpClient?.dispose()
    await host?.close()
    await stubScm?.close()
    await db.drop()
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('attribution reachability is observed independently of authorization and rejected writes', {
  category: 'unit', reason: 'Exercises the managed transport without a live host.',
}, async () => {
  const transport = new Transport({ serverComponentId: 'code-attribution', logger: { info() {}, warn() {}, error() {} } })
  checkpoint.equal(transport.server(), 'unchecked')
  checkpoint.equal(transport.serverCheckedAt(), undefined)
  await transport.probe(async () => ({ l1: 'ready' }))
  checkpoint.equal(transport.server(), 'ready')
  const checked = transport.serverCheckedAt()
  checkpoint.ok(checked)
  await checkpoint.rejects(transport.putRepository(async () => { throw new Error('conflict (409)') }, {}), /conflict/)
  checkpoint.equal(transport.server(), 'ready')
  checkpoint.equal(transport.serverCheckedAt(), checked)
  await transport.probe(async () => ({ l1: 'unreachable' }))
  checkpoint.equal(transport.server(), 'unavailable')
  await checkpoint.rejects(transport.probe(async () => ({})), /探测结果无效/)
  checkpoint.equal(transport.server(), 'unavailable')
})

caseTest('S7 client boundary: persisted dataDir survives restart and corrupted state files fail explicitly without silent reset', {
  category: 'harness',
  reason: 'Drives real dataPlatformClient instances directly against temporary dataDir directories to verify atomic persistence survival across restart and explicit corruption detection.',
  timeout: 60_000,
}, async () => {
  const root = await mkdtemp(join(realpathSync(tmpdir()), 'dp-boundary-s7-client-'))
  const codexSessionsRoot = join(root, 'codex-sessions')
  const peer = codexCapturePeer(codexSessionsRoot, true)
  let client1: Awaited<ReturnType<typeof startRealDataPlatformClient>> | undefined
  let client2: Awaited<ReturnType<typeof startRealDataPlatformClient>> | undefined
  let client3: Awaited<ReturnType<typeof startRealDataPlatformClient>> | undefined
  let corruptConsentClient: Awaited<ReturnType<typeof startRealDataPlatformClient>> | undefined
  let corruptCollectionClient: Awaited<ReturnType<typeof startRealDataPlatformClient>> | undefined
  let corruptUnitClient: Awaited<ReturnType<typeof startRealDataPlatformClient>> | undefined
  let caClient1: Awaited<ReturnType<typeof startRealCodeAttributionClient>> | undefined
  let caClient2: Awaited<ReturnType<typeof startRealCodeAttributionClient>> | undefined
  let corruptCaClient: Awaited<ReturnType<typeof startRealCodeAttributionClient>> | undefined

  try {
    const dataDir = join(root, 'client-data')
    const sessionsRoot = join(root, 'icode-sessions')
    const repoDir = join(root, 'git-repo')
    await mkdir(codexSessionsRoot, { recursive: true })
    await initTempGitRepository(repoDir, 'src/demo.ts', codeLines('demo', 6), `https://${REPOSITORY_HOST}/${REPOSITORY_PATH}.git`)

    const sessionId = 'bbbbbbbb-1111-2222-3333-444444444444'
    const sessionDir = join(sessionsRoot, sessionId.replaceAll('-', '').slice(0, 12))
    await mkdir(sessionDir, { recursive: true })
    await writeFile(join(sessionDir, 'session.json'), JSON.stringify({
      meta: {
        schema_version: 1,
        session_id: sessionId,
        kind: 'chat',
        title: 'Persisted queue session',
        primary_cwd: repoDir,
        created_at: '2026-10-20T08:00:00.000Z',
        updated_at: '2026-10-20T08:01:00.000Z',
      },
      session_checkpoint_id: 'cp-s7-1',
      state: {
        turn_counter: 1,
        messages: [
          { role: 'user', contents: [{ type: 'text', text: 'Check restart survival' }] },
          { role: 'assistant', contents: [{ type: 'text', text: 'Persisted to disk' }] },
        ],
        compressed_msgs: [],
      },
    }), 'utf8')

    const offlineCallPlugin: CallClientPlugin = async (pluginId, input) => {
      const req = (input && typeof input === 'object' ? input : {}) as Record<string, unknown>
      if (pluginId === 'account-access') {
        if (req.action === 'status') return { account: { signedIn: true, userId: 's7-user' } }
        if (req.action === 'request-identity') return { contractVersion: 1, subject: 's7-user', serviceBindingId: `sha256:${'c'.repeat(64)}` }
        if (req.action === 'invoke' || req.action === 'invoke-bound') throw new Error('upstream unavailable (503)')
        throw new Error(`unexpected account-access action: ${String(req.action)}`)
      }
      if (pluginId === 'hook-management') {
        if (req.action === 'hook.targets.list') return { targets: [] }
        if (req.action === 'hooks.list') return { registrations: [] }
        if (req.action === 'hooks.check') return { registrations: [] }
        if (req.action === 'hooks.bindings') return { bindings: [] }
        if (req.action === 'hook.targets.declare') return { ok: true, repositories: Array.isArray(req.repositories) ? req.repositories : [] }
        if (req.action === 'hook.targets.probe') return { usable: false, state: 'vanished', reason: 'not configured in boundary fixture' }
        return { ok: true }
      }
      if (pluginId === 'agent-management') {
        if (req.action === 'session.capture.sources') return peer.call(pluginId, input)
        throw new Error(`unexpected agent-management action: ${String(req.action)}`)
      }
      throw new Error(`unexpected plugin: ${pluginId}`)
    }

    client1 = await startRealDataPlatformClient(dataDir, { businessUrl: 'https://hub.example.invalid' })
    const consentEnabled = await client1.service.call({ action: 'consent.set', enabled: true }, offlineCallPlugin) as ConsentResult
    checkpoint.equal(consentEnabled.consent.enabled, true)
    checkpoint.equal(consentEnabled.consent.bindingState, 'bound')

    const configured = await client1.service.call({
      action: 'collection.configure',
      sessionsRoot,
      codexSessionsRoot,
      repositoryPath: repoDir,
    }, offlineCallPlugin) as CollectionResult
    checkpoint.equal(configured.collection.sessionsRoot, sessionsRoot)
    checkpoint.equal(configured.collection.codexSessionsRoot, codexSessionsRoot)
    checkpoint.ok(configured.repositories.includes(await realpath(repoDir)))

    const synced = await client1.service.call({ action: 'local.sync', sessionIds: [sessionId], budgetMs: 5_000 }, offlineCallPlugin) as LocalSyncResult
    checkpoint.ok(synced.outcome === 'unavailable' || synced.outcome === 'partial', JSON.stringify(synced))

    const statusBefore = await client1.service.call({ action: 'status' }, offlineCallPlugin) as StatusProjection
    const diagBefore = await client1.service.call({ action: 'diagnostics' }, offlineCallPlugin) as DiagnosticsResult
    const queueBefore = await client1.service.call({ action: 'queue.list', limit: 50 }, offlineCallPlugin) as QueuePage
    const sourcesBefore = await client1.service.call({ action: 'local.sources' }, offlineCallPlugin) as SessionSource[]
    const contextBefore = await client1.service.call({ action: 'collection.context.get' }, offlineCallPlugin) as { repositories: Array<{ root: string; identity: string }> }

    checkpoint.equal(statusBefore.storage, 'ok')
    checkpoint.equal(diagBefore.storage, 'ok')
    checkpoint.ok(queueBefore.items.length >= 1, 'local.sync against unavailable server must persist queued units on disk')
    checkpoint.equal(sourcesBefore.length, 1)
    checkpoint.equal(sourcesBefore[0]!.agentTool, 'codex')
    checkpoint.ok(statusBefore.collection.observedRepositories >= 1)
    const realRepoDir = await realpath(repoDir)
    checkpoint.ok(contextBefore.repositories.some(repo => repo.root === realRepoDir))

    await client1.dispose()
    client1 = undefined

    client2 = await startRealDataPlatformClient(dataDir, { businessUrl: 'https://hub.example.invalid' })
    const statusAfter = await client2.service.call({ action: 'status' }, offlineCallPlugin) as StatusProjection
    const diagAfter = await client2.service.call({ action: 'diagnostics' }, offlineCallPlugin) as DiagnosticsResult
    const queueAfter = await client2.service.call({ action: 'queue.list', limit: 50 }, offlineCallPlugin) as QueuePage
    const sourcesAfter = await client2.service.call({ action: 'local.sources' }, offlineCallPlugin) as SessionSource[]
    const contextAfter = await client2.service.call({ action: 'collection.context.get' }, offlineCallPlugin) as { repositories: Array<{ root: string; identity: string }> }

    checkpoint.equal(statusAfter.storage, 'ok')
    checkpoint.deepEqual(statusAfter.consent, statusBefore.consent)
    checkpoint.equal(statusAfter.collection.sessionsRoot, sessionsRoot)
    checkpoint.equal(statusAfter.collection.codexSessionsRoot, codexSessionsRoot)
    checkpoint.equal(statusAfter.collection.autoCollectSince, statusBefore.collection.autoCollectSince)
    checkpoint.deepEqual(contextAfter.repositories, contextBefore.repositories)
    checkpoint.deepEqual(statusAfter.queue, statusBefore.queue)
    checkpoint.equal(diagAfter.storage, 'ok')
    checkpoint.equal(diagAfter.dataDir, dataDir)
    checkpoint.deepEqual(diagAfter.queue, diagBefore.queue)
    checkpoint.deepEqual(queueAfter.items, queueBefore.items)
    checkpoint.deepEqual(sourcesAfter, sourcesBefore)

    const consentDisabled = await client2.service.call({ action: 'consent.set', enabled: false }, offlineCallPlugin) as ConsentResult
    checkpoint.equal(consentDisabled.consent.enabled, false)
    await client2.dispose()
    client2 = undefined

    client3 = await startRealDataPlatformClient(dataDir, { businessUrl: 'https://hub.example.invalid' })
    const statusDisabled = await client3.service.call({ action: 'status' }, offlineCallPlugin) as StatusProjection
    checkpoint.equal(statusDisabled.consent.enabled, false)
    checkpoint.equal(statusDisabled.consent.decidedAt, consentDisabled.consent.decidedAt)
    checkpoint.deepEqual(statusDisabled.consent.binding, consentDisabled.consent.binding)
    await client3.dispose()
    client3 = undefined

    const caDataDir = join(root, 'ca-client-data')
    caClient1 = await startRealCodeAttributionClient(caDataDir, { businessUrl: 'https://hub.example.invalid' })
    const caConfigured = await caClient1.service.call({
      action: 'config.set',
      attributionMode: 'teams',
      authorNote: 'github',
      sessionsRoot,
    }, offlineCallPlugin) as AttributionConfigResult
    checkpoint.equal(caConfigured.config.attributionMode, 'teams')
    checkpoint.equal(caConfigured.config.authorNote, 'github')
    checkpoint.equal(caConfigured.config.sessionsRoot, sessionsRoot)
    await caClient1.dispose()
    caClient1 = undefined

    caClient2 = await startRealCodeAttributionClient(caDataDir, { businessUrl: 'https://hub.example.invalid' })
    const caStatusAfter = await caClient2.service.call({ action: 'status' }, offlineCallPlugin) as AttributionStatusProjection
    checkpoint.equal(caStatusAfter.storage, 'ok')
    checkpoint.equal(caStatusAfter.attributionMode, 'teams')
    checkpoint.equal(caStatusAfter.authorNote, 'github')
    await caClient2.dispose()
    caClient2 = undefined

    const corruptCaDir = join(root, 'corrupt-ca-config')
    await mkdir(join(corruptCaDir, 'state'), { recursive: true })
    await writeFile(join(corruptCaDir, 'state', 'config.json'), JSON.stringify({ authorNote: 'invalid-provider' }), 'utf8')
    corruptCaClient = await startRealCodeAttributionClient(corruptCaDir)
    const corruptCaStatus = await corruptCaClient.service.call({ action: 'status' }, offlineCallPlugin) as AttributionStatusProjection
    checkpoint.equal(corruptCaStatus.storage, 'corrupt')
    await checkpoint.rejects(
      () => corruptCaClient!.service.call({ action: 'config.set', authorNote: 'github' }, offlineCallPlugin),
      /local config storage is corrupt/,
    )
    await corruptCaClient.dispose()
    corruptCaClient = undefined

    const corruptConsentDir = join(root, 'corrupt-consent')
    await mkdir(join(corruptConsentDir, 'state'), { recursive: true })
    await writeFile(join(corruptConsentDir, 'state', 'consent.json'), 'veil7-corrupt-consent', 'utf8')
    corruptConsentClient = await startRealDataPlatformClient(corruptConsentDir)
    const corruptConsentStatus = await corruptConsentClient.service.call({ action: 'status' }, offlineCallPlugin) as StatusProjection
    const corruptConsentDiag = await corruptConsentClient.service.call({ action: 'diagnostics' }, offlineCallPlugin) as DiagnosticsResult
    checkpoint.equal(corruptConsentStatus.storage, 'corrupt')
    checkpoint.match(corruptConsentStatus.corruption ?? '', /state\/consent\.json/)
    checkpoint.equal(corruptConsentDiag.storage, 'corrupt')
    checkpoint.match(corruptConsentDiag.corruption ?? '', /state\/consent\.json/)
    checkpoint.doesNotMatch(corruptConsentStatus.corruption ?? '', /veil7-/)
    checkpoint.doesNotMatch(corruptConsentDiag.corruption ?? '', /veil7-/)
    checkpoint.equal(corruptConsentStatus.consent.enabled, false)
    await checkpoint.rejects(
      () => corruptConsentClient!.service.call({ action: 'consent.set', enabled: false }, offlineCallPlugin),
      /local queue storage is corrupt/,
    )
    const blockedSync = await corruptConsentClient.service.call({ action: 'local.sync', sessionIds: [sessionId] }, offlineCallPlugin) as LocalSyncResult
    checkpoint.equal(blockedSync.outcome, 'blocked')
    checkpoint.equal(blockedSync.blockedBy, 'storage')
    await corruptConsentClient.dispose()
    corruptConsentClient = undefined

    const corruptCollectionDir = join(root, 'corrupt-collection')
    await mkdir(join(corruptCollectionDir, 'state'), { recursive: true })
    await writeFile(join(corruptCollectionDir, 'state', 'collection.json'), JSON.stringify({ autoCollectSince: 'not-a-timestamp' }), 'utf8')
    corruptCollectionClient = await startRealDataPlatformClient(corruptCollectionDir)
    const corruptCollectionDiag = await corruptCollectionClient.service.call({ action: 'diagnostics' }, offlineCallPlugin) as DiagnosticsResult
    checkpoint.equal(corruptCollectionDiag.storage, 'corrupt')
    checkpoint.match(corruptCollectionDiag.corruption ?? '', /state\/collection\.json/)
    await checkpoint.rejects(
      () => corruptCollectionClient!.service.call({ action: 'collection.configure', sessionsRoot }, offlineCallPlugin),
      /local queue storage is corrupt/,
    )
    await corruptCollectionClient.dispose()
    corruptCollectionClient = undefined

    const corruptUnitDir = join(root, 'corrupt-unit')
    await mkdir(join(corruptUnitDir, 'queue', 'units', 'session'), { recursive: true })
    await writeFile(join(corruptUnitDir, 'queue', 'units', 'session', 'broken.json'), JSON.stringify({ unitId: 42 }), 'utf8')
    corruptUnitClient = await startRealDataPlatformClient(corruptUnitDir)
    const corruptUnitDiag = await corruptUnitClient.service.call({ action: 'diagnostics' }, offlineCallPlugin) as DiagnosticsResult
    checkpoint.equal(corruptUnitDiag.storage, 'corrupt')
    checkpoint.match(corruptUnitDiag.corruption ?? '', /queue\/units\/session\/broken\.json/)
    await checkpoint.rejects(
      () => corruptUnitClient!.service.call({ action: 'queue.discard', unitIds: ['x'], reason: 'cleanup' }, offlineCallPlugin),
      /local queue storage is corrupt/,
    )
  } finally {
    await client1?.dispose()
    await client2?.dispose()
    await client3?.dispose()
    await caClient1?.dispose()
    await caClient2?.dispose()
    await corruptCaClient?.dispose()
    await corruptConsentClient?.dispose()
    await corruptCollectionClient?.dispose()
    await corruptUnitClient?.dispose()
    await peer.close()
    await rm(root, { recursive: true, force: true })
  }
})

flowTest('S7 server boundary: legacy sessions, unified ss_* records and attribution survive Business Host restart with zero loss', {
  category: 'business',
  timeout: 120_000,
}, async flow => {
  const root = await mkdtemp(join(realpathSync(tmpdir()), 'dp-boundary-s7-server-'))
  const db = await createIsolatedDatabase()
  const records: TelemetryRecord[] = []
  let host1: Awaited<ReturnType<typeof createBusinessHost>> | undefined
  let host2: Awaited<ReturnType<typeof createBusinessHost>> | undefined
  let stubScm: Awaited<ReturnType<typeof startStubCodeHub>> | undefined

  const witness = bindObservedOperation(flow, () => records, {
    name: 'code-attribution.server.attribution.list',
    componentId: 'code-attribution-server',
    terminal: 'ok',
    parentOperations: [
      { name: 'service.http.request', componentId: 'teams-business-host' },
      { name: 'business.request', componentId: 'code-attribution-server' },
      { name: 'service.business.call', componentId: 'code-attribution-server' },
    ],
    checkpoints: {
      survived: { event: 'operation.completed', attributes: { name: 'code-attribution.server.attribution.list' } },
    },
  })

  try {
    await witness.checkpoint('survived', async (a: Assertions) => {
      const commitSha = '4'.repeat(40)
      const treeSha = '5'.repeat(40)
      const repoIdentity = sha256Hex('s7-server-repo-identity')
      const lines = codeLines('restart', 12)
      stubScm = await startStubCodeHub([{
        number: 11,
        title: 'Restart survival MR',
        state: 'merged',
        mergedAt: '2026-10-20T12:00:00+08:00',
        updatedAt: '2026-10-20T12:00:00+08:00',
        headSha: commitSha,
        commits: [commitSha],
        files: [{ path: 'src/persist.ts', lines }],
      }])

      const connectionsFile = join(root, 'scm-connections.json')
      await writeFile(connectionsFile, JSON.stringify([{
        id: 'conn-1',
        provider: 'codehub',
        api_url: stubScm.origin,
        token: 'stub-token',
        repository_hosts: [REPOSITORY_HOST],
        requests_per_second: 50,
        sync_window_days: 90,
      }]), 'utf8')

      const objectStorageRoot = join(root, 'shared-objects')
      const hostOptions = (serviceDir: string, captureTelemetry: boolean) => ({
        dataDir: join(root, serviceDir),
        publicKey: dataAccessTestKeys.publicKey,
        token: 'management-secret',
        callToken: 'service-secret',
        authorizerComponentId: 'account-access-server',
        pg: { url: db.pgUrl, maxConnections: 8 },
        ...(captureTelemetry ? { recordTelemetry: (record: TelemetryRecord) => records.push(record) } : {}),
        pluginSecrets: { 'code-attribution-server': { scmConnectionsFile: connectionsFile } },
        objectStorage: {
          schemaVersion: 1 as const,
          stores: { local: { provider: 'fs' as const, root: objectStorageRoot, basePrefix: 's7-server/' } },
          bindings: {
            'account-access-server': { store: 'local', permissions: ['upload' as const, 'download' as const, 'stat' as const, 'delete' as const], maxUploadBytes: 2 * 1024 * 1024, maxAccessTtlSeconds: 60 },
            'data-platform-server': { store: 'local', permissions: ['upload' as const, 'download' as const, 'stat' as const], maxUploadBytes: 256 * 1024 * 1024, maxAccessTtlSeconds: 300 },
          },
        },
      })

      host1 = await createBusinessHost(hostOptions('service-1', false))
      await applyCoreServerPlugins(host1.url, 'management-secret', join(root, 'artifacts-1'), (actual, expected, msg) => a.equal(actual, expected, msg))

      const callHost = async (baseUrl: string, componentId: string, input: Record<string, unknown>, token?: string, injectTrace = false) => {
        const headers: Record<string, string> = {
          'content-type': 'application/json',
          ...(token ? { authorization: `Bearer ${token}` } : {}),
        }
        if (injectTrace) traceHeaders(headers)
        const response = await fetch(`${baseUrl}/business/${componentId}/call`, {
          method: 'POST',
          headers,
          body: JSON.stringify({ input }),
        })
        const body = await response.json() as Record<string, unknown>
        a.equal(response.status, 200, JSON.stringify(body))
        return body
      }
      const serviceCall = async (baseUrl: string, componentId: string, input: Record<string, unknown>) => {
        const response = await fetch(`${baseUrl}/components/${componentId}/call`, {
          method: 'POST',
          headers: { authorization: 'Bearer service-secret', 'content-type': 'application/json' },
          body: JSON.stringify({ input }),
        })
        const body = await response.json() as Record<string, unknown>
        a.equal(response.status, 200, JSON.stringify(body))
        return body
      }

      const owner = await callHost(host1.url, 'account-access-server', { action: 'register', username: 's7-owner', password: 'owner-password-7' }) as { userId: string; accessToken: string }
      const member = await callHost(host1.url, 'account-access-server', { action: 'register', username: 's7-member', password: 'member-password-7' }) as { userId: string; accessToken: string }
      await configureGroupAdministrators(host1.url, 'management-secret', [owner.userId])
      const team = await callHost(host1.url, 'team-groups-server', { action: 'create', name: 'Restart Team' }, owner.accessToken) as { id: string }
      await callHost(host1.url, 'team-groups-server', { action: 'add-member', groupId: team.id, userId: member.userId }, owner.accessToken)
      const projectId = randomUUID()
      await callHost(host1.url, 'project-management-server', {
        action: 'project.create',
        projectId,
        teamId: team.id,
        operationId: 's7-project-create',
        definition: {
          name: 'Restart Project',
          description: '',
          businessOwnerId: owner.userId,
          visibility: 'public',
          repository: { repositoryId: 'primary', remoteUrl: `https://${REPOSITORY_HOST}/${REPOSITORY_PATH}.git`, identity: `${REPOSITORY_HOST}/${REPOSITORY_PATH}` },
          resources: [],
        },
      }, owner.accessToken)

      const legacySessionId = 's7-legacy-session-1'
      const legacySnapshotPayload = {
        meta: { session_id: legacySessionId, title: 'Legacy persisted session' },
        state: { turn_counter: 1, messages: [{ role: 'user', text: 'Legacy content survives restart' }] },
      }
      const legacyIngested = await ingestLegacySessionOverHttp(
        host1.url,
        owner.accessToken,
        {
          sessionId: legacySessionId,
          title: 'Legacy persisted session',
          repositoryIdentities: [repoIdentity],
          snapshotPayload: legacySnapshotPayload,
        },
        (actual, expected, msg) => a.equal(actual, expected, msg),
        (value, msg) => a.ok(value, msg),
      )

      await callHost(host1.url, 'code-attribution-server', {
        action: 'repository.put',
        schema: 'repository/1.0',
        repositoryIdentity: repoIdentity,
        remote: { host: REPOSITORY_HOST, path: REPOSITORY_PATH, urlKind: 'https' },
        remoteDigest: sha256Hex(`${REPOSITORY_HOST}/${REPOSITORY_PATH}`),
        observedAt: '2026-10-19T12:00:00Z',
      }, owner.accessToken)

      await callHost(host1.url, 'code-attribution-server', {
        action: 'adoption.put',
        schema: 'adoption-evidence/1.0',
        repositoryIdentity: repoIdentity,
        commit: { sha: commitSha, treeSha },
        observedAt: '2026-10-19T12:05:00Z',
        digest: sha256Hex(`s7-adoption:${commitSha}`),
        items: [{
          path: 'src/persist.ts',
          sessionId: legacySessionId,
          turnId: 'turn-1',
          operation: 'create',
          match: 'file_exact',
          evidenceQuality: 'exact',
          adoptedLines: 12,
          diffAddedLines: 12,
          adoptedRanges: [[1, 12]],
          contentHash: sha256Hex(lines.join('\n')),
          stagedBlobSha: 'e'.repeat(40),
        }],
        totals: { matchedFiles: 1, adoptedLines: 12, unmatchedStagedFiles: 0 },
      }, owner.accessToken)

      await callHost(host1.url, 'code-attribution-server', {
        action: 'commit.put',
        schema: 'commit/2.0',
        repositoryIdentity: repoIdentity,
        commit: { sha: commitSha, treeSha },
        author: { name: 'Restart Test', email: 'restart@example.test', at: '2026-10-19T12:04:00Z' },
        committer: { name: 'Restart Test', email: 'restart@example.test', at: '2026-10-19T12:04:00Z' },
        observation: { outcome: 'matched', candidatesChecked: 1, changedPaths: 1 },
        evidenceOrigin: 'live',
        timeBasis: 'reflog',
        observedAt: '2026-10-19T12:05:00Z',
      }, owner.accessToken)

      await callHost(host1.url, 'code-attribution-server', {
        action: 'attribution.locate',
        url: `https://${REPOSITORY_HOST}/${REPOSITORY_PATH}/merge_requests/11`,
      }, owner.accessToken)

      const streamId = `s7-stream-${randomUUID().slice(0, 8)}`
      const personalCtx = {
        scope: { kind: 'personal-session', sessionSpaceId: `space-${streamId}` },
        bindingId: `personal-${streamId}`,
        scopeRevision: 1,
      }
      await callHost(host1.url, 'data-platform-server', {
        ...personalCtx,
        action: 'shared-session.source.register',
        operationId: `s7-reg-${streamId}`,
        streamId,
        title: 'Unified restart session',
        identity: {
          adapterId: 'agy',
          instanceId: 's7-device-1',
          nativeSessionId: 's7-native-001',
          workspaceId: 's7-ws-1',
        },
      }, owner.accessToken)

      await callHost(host1.url, 'data-platform-server', {
        ...personalCtx,
        action: 'shared-session.bind',
        operationId: `s7-bind-${streamId}`,
        streamId,
        selection: 'entire-session',
        expectedScopeRevision: 0,
      }, owner.accessToken)

      await callHost(host1.url, 'session-management-server', {
        action: 'shared-session.index.upsert',
        operationId: `s7-index-${streamId}`,
        streamId,
        adapterId: 'agy',
        tool: 'agy',
        title: 'Unified restart session',
        cwd: '/work/restart-repo',
        repoIdentity: `${REPOSITORY_HOST}/${REPOSITORY_PATH}`,
        touchedFiles: ['src/persist.ts'],
        text: sessionText([
          {
            turnId: 'ut-1',
            turnNumber: 1,
            role: 'user',
            content: 'Verify unified session storage survives business host restart',
            touchedFiles: ['src/persist.ts'],
            createdAt: '2026-10-20T12:00:00.000Z',
          },
          {
            turnId: 'ut-2',
            turnNumber: 2,
            role: 'assistant',
            content: 'Both PostgreSQL metadata and object storage blocks remain intact',
            touchedFiles: ['src/persist.ts'],
            createdAt: '2026-10-20T12:01:00.000Z',
          },
        ]),
      }, owner.accessToken)

      const claimed = await callHost(host1.url, 'session-management-server', {
        action: 'project-session.claim',
        projectId,
        streamId,
      }, owner.accessToken) as { sessionId: string }
      const projectSessionId = claimed.sessionId

      const sessionsListBefore = await callHost(host1.url, 'data-platform-server', { action: 'sessions.list', limit: 20 }, owner.accessToken)
      const sessionGetBefore = await callHost(host1.url, 'data-platform-server', { action: 'sessions.get', sessionId: legacySessionId }, owner.accessToken)
      const scanBefore = await serviceCall(host1.url, 'data-platform-server', { action: 'sessions.scan', cursor: '1970-01-01T00:00:00.000Z', limit: 20 })
      const locateBefore = await serviceCall(host1.url, 'data-platform-server', { action: 'objects.locate', sha256: legacyIngested.digest }) as { found: boolean; sizeBytes: number; ticket: { url: string; method: string; headers: Record<string, string> } }
      a.equal(locateBefore.found, true)
      a.equal(locateBefore.sizeBytes, legacyIngested.bytes.length)
      const projectQueryBefore = await callHost(host1.url, 'session-management-server', { action: 'project-session.query', projectId, limit: 20 }, member.accessToken)
      const projectTextBefore = await callHost(host1.url, 'session-management-server', { action: 'project-session.text.read', projectId, sessionId: projectSessionId, fromTurn: 1 }, member.accessToken)
      const attrListBefore = await callHost(host1.url, 'code-attribution-server', { action: 'attribution.list', repositoryKey: REPOSITORY_KEY }, owner.accessToken)
      const attrDiffBefore = await callHost(host1.url, 'code-attribution-server', { action: 'attribution.diff', repositoryKey: REPOSITORY_KEY, number: 11, path: 'src/persist.ts', mode: 'added' }, owner.accessToken)

      await host1.close()
      host1 = undefined
      await stubScm.close()
      stubScm = undefined

      host2 = await createBusinessHost(hostOptions('service-2', true))
      await applyCoreServerPlugins(host2.url, 'management-secret', join(root, 'artifacts-2'), (actual, expected, msg) => a.equal(actual, expected, msg))

      const sessionsListAfter = await callHost(host2.url, 'data-platform-server', { action: 'sessions.list', limit: 20 }, owner.accessToken)
      a.deepEqual(sessionsListAfter, sessionsListBefore)

      const sessionGetAfter = await callHost(host2.url, 'data-platform-server', { action: 'sessions.get', sessionId: legacySessionId }, owner.accessToken)
      a.deepEqual(sessionGetAfter, sessionGetBefore)

      const scanAfter = await serviceCall(host2.url, 'data-platform-server', { action: 'sessions.scan', cursor: '1970-01-01T00:00:00.000Z', limit: 20 })
      a.deepEqual(scanAfter, scanBefore)

      const locateAfter = await serviceCall(host2.url, 'data-platform-server', { action: 'objects.locate', sha256: legacyIngested.digest }) as { found: boolean; sizeBytes: number; ticket: { url: string; method: string; headers: Record<string, string> } }
      a.equal(locateAfter.found, true)
      a.equal(locateAfter.sizeBytes, legacyIngested.bytes.length)
      const downloaded = await fetch(locateAfter.ticket.url, { method: locateAfter.ticket.method, headers: locateAfter.ticket.headers })
      a.equal(downloaded.status, 200)
      a.equal(Buffer.from(await downloaded.arrayBuffer()).toString('utf8'), legacyIngested.bytes.toString('utf8'))

      const projectQueryAfter = await callHost(host2.url, 'session-management-server', { action: 'project-session.query', projectId, limit: 20 }, member.accessToken)
      a.deepEqual(projectQueryAfter, projectQueryBefore)

      const projectTextAfter = await callHost(host2.url, 'session-management-server', { action: 'project-session.text.read', projectId, sessionId: projectSessionId, fromTurn: 1 }, member.accessToken)
      a.deepEqual(projectTextAfter, projectTextBefore)

      const attrListAfter = await witness.run(() =>
        callHost(host2!.url, 'code-attribution-server', { action: 'attribution.list', repositoryKey: REPOSITORY_KEY }, owner.accessToken, true),
      )
      a.deepEqual(attrListAfter, attrListBefore)

      const attrDiffAfter = await callHost(host2.url, 'code-attribution-server', { action: 'attribution.diff', repositoryKey: REPOSITORY_KEY, number: 11, path: 'src/persist.ts', mode: 'added' }, owner.accessToken)
      a.deepEqual(attrDiffAfter, attrDiffBefore)
    })
  } finally {
    await host1?.close()
    await host2?.close()
    await stubScm?.close()
    await db.drop()
    await rm(root, { recursive: true, force: true })
  }
})

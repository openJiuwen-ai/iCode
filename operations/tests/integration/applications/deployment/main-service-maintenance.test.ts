// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { caseTest, checkpoint as assert } from '../../../../../engineering/testing/flow-test.js'
import { testPgOptions } from '../../../../../engineering/testing/service-pg.js'
import { fixtureRelease as release, fixtureMainCandidate as candidate } from '../../../../../engineering/tests/support/release/main-candidate.js'
import { sha256 } from '../../../../../engineering/release/src/releases.js'
import { createBusinessHost } from '../../../../../framework/service/business-host/src/runtime/server.js'
import { RemoteBusinessHost } from '../../../../../console/src/service-client.js'
import { setupTelemetry } from '../../../../../observability/telemetry/src/telemetry.js'
import { CliRegistry } from '../../../../../framework/shared/cli/cli-registry.js'
import { registerControlCommands } from '../../../../../console/src/cli/commands.js'
import { HttpError } from '../../../../../framework/shared/http/request-contract.js'
import { createDeploymentController } from '../../../../applications/deployment/src/delivery/deployment-controller.js'
import { createDeploymentPlan } from '../../../../applications/deployment/src/runtime/deployment-plan.js'
import { startDeployment } from '../../../../applications/deployment/src/delivery/deployment-execution.js'
import { createAdminDeploymentService } from '../../../../applications/deployment/src/admin/deployments.js'
import { createDeploymentRoutes } from '../../../../applications/deployment/src/routes/deployments.js'
import type { StoredDeploymentExecution, StoredDeploymentPreview } from '../../../../applications/deployment/contracts/deployment-records.js'
import { prepareBusinessInstallation } from '../../../../applications/deployment/install/business/remote.js'
import { acquireFileLock } from '../../../../../framework/shared/file-lock/file-lock.js'
import { assertHostInstallationHold, serverInstallStatus } from '../../../../applications/deployment/install/server/install-recovery.js'

caseTest('MAIN public CLI reconciles an orphaned installation hold and upgrades or restores Service while preserving the original offline client transaction', {
  category: 'harness', reason: 'Runs the remote prepare lock, explicit recovery after an observed task failure, CLI, authenticated HTTP, controller CAS and real Service installation/recovery with PostgreSQL; unknown holds and the offline switching client retain their original identity.',
}, async () => {
  for (const fail of [false, true]) {
    const root = await mkdtemp(join(tmpdir(), 'main-service-maintenance-http-')), telemetry = setupTelemetry({ serviceName: 'main-service-maintenance-http' })
    let service: Awaited<ReturnType<typeof createBusinessHost>> | undefined
    let remote: RemoteBusinessHost | undefined, controller: ReturnType<typeof createDeploymentController> | undefined
    let http: ReturnType<typeof createServer> | undefined
    try {
      service = await createBusinessHost({ dataDir: join(root, 'service'), token: 'fixture-management', callToken: 'fixture-business', pg: testPgOptions() })
      remote = new RemoteBusinessHost(service.url, 'fixture-management', telemetry.observe)
      const blobs = new Map<string, Buffer>()
      const makeService = (version: string, broken = false) => {
        const bytes = Buffer.from(JSON.stringify({ componentId: 'maintenance-server', version, hostApi: 'server-v1', featureId: 'maintenance',
          entry: 'business.mjs', contract: 'contract.json', dependencies: [], pluginScope: { layer: 'business', id: 'maintenance' }, files: {
            'contract.json': '{}', 'business.mjs': `export const version=${JSON.stringify(version)}; export default ctx=>ctx.provide('maintenance-server',{version,health(){${broken ? "throw new Error('injected maintenance target failure')" : 'return true'}},call:()=>version})`,
          } }))
        const result = release('maintenance-server', version, [], { hostApi: 'server-v1', sha256: sha256(bytes), size: bytes.length })
        blobs.set(result.sha256, bytes); return result
      }
      const prior = makeService('0.9.0'), before = makeService('1.0.0'), after = makeService('1.1.0', fail)
      await remote.apply(before, blobs.get(before.sha256)!)
      const oldCore = release('client-core', '0.9.0', [], { hostApi: 'component-v1', type: 'platform' })
      const core = release('client-core', '1.0.0', [], { hostApi: 'component-v1', type: 'platform' })
      const consumer = release('maintenance-client', '1.0.0', [{ componentId: before.componentId, range: '>=1.0.0 <2.0.0-0', host: 'service' }], { hostApi: '5' })
      const installation = (r: typeof core) => ({ version: r.version, digest: r.sha256, artifactSha256: r.sha256, enabled: true })
      const previous = candidate([before, core, consumer]), selected = candidate([after, core, consumer])
      const plan = createDeploymentPlan({ candidate: previous, catalogRevision: 'f'.repeat(64), releases: [before, core, consumer],
        baselines: [{ nodeId: 'server', role: 'server', components: [{ release: prior, installation: installation(prior) }] },
          { nodeId: 'offline-client', role: 'client', components: [{ release: oldCore, installation: installation(oldCore) }] }],
        scope: 'all', nodeIds: ['offline-client'], targets: [before, core, consumer], createdBy: 'admin', createdAt: new Date().toISOString(), prepareTimeoutMs: 60_000 })
      const pending: StoredDeploymentExecution = { ...startDeployment(plan, 'independent'), requestId: plan.id, serverOperations: [], clientPreparationOnly: true }
      pending.hosts.find(host => host.nodeId === 'offline-client')!.phase = 'switching'
      pending.hosts.find(host => host.nodeId === 'server')!.phase = 'completed'
      const current = { nodes: ['offline-client', 'validation'].map(id => ({ id, userId: 'admin', credentialHash: 'fixture', hostname: id, platform: 'linux' as const,
        health: 'offline' as const, lastSeenAt: new Date(Date.now() - 60_000).toISOString(), components: [{ id: oldCore.componentId, version: oldCore.version,
          type: 'platform' as const, health: 'healthy' as const, dependencies: [], installation: installation(oldCore) }] })),
        deployments: [pending], deploymentPreviews: [] as StoredDeploymentPreview[], deploymentReleaseSnapshots: [], deploymentAuditRecords: [],
        mainDeploymentHold: undefined as { candidateId: string; createdBy: string; createdAt: string } | undefined }
      const frozen = structuredClone(pending), history = [prior, before, after, oldCore, core, consumer]
      const installationRoot = join(root, 'installation'), installationState = join(root, 'state')
      await mkdir(installationRoot); await mkdir(join(installationState, 'control'), { recursive: true })
      const state = { current, withStore: async <T>(work: () => Promise<T>) => work(), readStore: async <T>(work: () => Promise<T>) => work(),
        save: async () => { await writeFile(join(installationState, 'control', 'server.json'), JSON.stringify(current)) } }
      const business = remote
      const make = () => createDeploymentController({ state, dataDir: join(root, 'control'), environmentPlugins: () => ({ defaults: [], disabled: [], config: {} }),
        prepareTimeoutMs: 60_000, offlineAfterMs: 30_000, now: Date.now, observe: telemetry.observe, runAdvance: async () => {}, allowAutoConfirmCore: false, mainInstance: true,
        mainClientAdmission: async () => ({ candidate: selected, accepted: false, validationNodeIds: ['validation'] }), executionCandidates: async () => [previous, selected], executionReleases: async () => history,
        catalog: async () => ({ candidate: selected, revision: 'f'.repeat(64), releases: selected.components.map(item => item.release), baselineReleases: history }),
        serverComponents: () => business.components(), business, artifact: async release => { const bytes = blobs.get(release.sha256); if (!bytes) throw new Error('unknown fixture artifact'); return bytes },
        toolArtifact: async () => { throw new Error('unexpected tool download') }, artifactUrl: () => 'http://127.0.0.1/fixture',
        prepareHosts: async () => { throw new Error('fixture has no Host replacement') }, advanceHosts: async () => { throw new Error('fixture has no Host replacement') } })
      controller = make()
      const admin = createAdminDeploymentService({ deployments: controller, state, managementGroups: async () => { throw new Error('unexpected group selection') } })
      const route = createDeploymentRoutes({ deployments: admin, withStore: state.readStore, sessionForAdmin: request => {
        if (request.headers.authorization !== 'Bearer fixture-admin') throw new HttpError(403, 'admin required')
        return { userId: 'admin', type: 'session' }
      } })
      http = createServer((request, response) => { void (async () => {
        const url = new URL(request.url!, 'http://localhost')
        if (url.pathname === '/api/server-overview') {
          if (request.headers.authorization !== 'Bearer fixture-admin') throw new HttpError(403, 'admin required')
          response.writeHead(200, { 'content-type': 'application/json' })
          response.end(JSON.stringify({ components: await business.components(), deploymentCapabilities: { requestIdentity: true, serverInstallationHold: true } }))
          return
        }
        await route(request, response, url)
      })().catch(error => {
        response.writeHead(error instanceof HttpError ? error.status : 500, { 'content-type': 'application/json' }); response.end(JSON.stringify({ error: error.message }))
      }) }).listen(0, '127.0.0.1')
      await once(http, 'listening')
      const config = join(root, 'cli.json'), origin = `http://127.0.0.1:${(http.address() as { port: number }).port}`
      await writeFile(config, JSON.stringify({ current: 'main', contexts: { main: { server: origin, environment: 'main', accessToken: 'fixture-admin' } } }))
      const cli = new CliRegistry(); await registerControlCommands(cli, config)
      const run = (args: string[]) => cli.run(['deployments', ...args, '--json'], 'icode-teams-control')
      const originalFailure = new Error('injected original task failure after acquiring hold and before installer entry')
      await assert.rejects((async () => {
        await run(['main-hold', '--action', 'acquire', '--candidate', previous.id])
        throw originalFailure
      })(), error => error === originalFailure)
      const originalHold = structuredClone(current.mainDeploymentHold)
      assert.equal(originalHold?.candidateId, previous.id)
      const prepareInput = { root: installationRoot, state: installationState, selectionId: selected.id,
        command: async (args: string[]) => (await cli.run([...args, '--json'], 'icode-teams-control')).value }
      await assert.rejects(prepareBusinessInstallation(prepareInput, async () => { throw new Error('injected prepare failure before hold acquisition') }), /injected prepare failure/)
      assert.deepEqual(current.mainDeploymentHold, originalHold, 'a failed prepare cannot consume the prior task hold')
      await assert.rejects(prepareBusinessInstallation(prepareInput, async () => ({ server: 'retain' })), /another task owns this installation/)
      assert.deepEqual(current.mainDeploymentHold, originalHold, 'successful preflight does not establish that the other task ended')
      assert.deepEqual((await serverInstallStatus(installationRoot, installationState)).transactions, [])
      await run(['main-hold', '--action', 'reconcile', '--candidate', selected.id,
        '--previous-candidate', originalHold!.candidateId, '--previous-owner', originalHold!.createdBy, '--previous-created-at', originalHold!.createdAt])
      for (let attempt = 0; attempt < 2; attempt++) {
        const prepared = await prepareBusinessInstallation(prepareInput, async () => {
          await assert.rejects(acquireFileLock(join(installationRoot, '.server-install.lock')), /lock failed/, 'preparation owns the same lock as the real installer')
          const actual = (await business.components()).find(item => item.id === before.componentId)!
          assert.equal(actual.health, 'healthy'); assert.equal(actual.installation!.artifactSha256, before.sha256)
          return { server: 'retain' }
        })
        assert.deepEqual(prepared, { server: 'retain' })
        assert.equal(current.mainDeploymentHold?.candidateId, selected.id)
        assert.deepEqual(current.deployments[0], frozen, 'hold reconciliation preserves the unresolved client transaction byte for byte')
      }
      await assert.rejects(readdir(join(installationRoot, 'server-install-holds')), { code: 'ENOENT' }, 'prepare never creates an automatic takeover intent')
      await run(['main-hold', '--action', 'release', '--candidate', selected.id])
      const preview = (await run(['preview', '--scope', 'server', '--all-latest'])).value as StoredDeploymentPreview
      assert.ok(preview.plan); await run(['start', '--id', preview.id])
      await controller.wake()
      const execution = current.deployments.find(item => item.requestId === preview.id)!
      const result = execution.hosts.find(host => host.nodeId === 'server')!
      assert.equal(result.phase, fail ? 'rolled-back' : 'completed', JSON.stringify(result))
      const actual = (await remote.components()).find(item => item.id === before.componentId)!
      assert.equal(actual.version, fail ? before.version : after.version)
      assert.equal(actual.installation!.artifactSha256, fail ? before.sha256 : after.sha256); assert.equal(actual.health, 'healthy')
      assert.deepEqual(current.deployments[0], frozen, 'actual Service installation and recovery preserve the unresolved client identity')
      const validation = (await run(['preview', '--scope', 'client', '--clients', 'validation', '--targets', 'client-core@1.0.0'])).value as StoredDeploymentPreview
      assert.ok(validation.plan); await run(['start', '--id', validation.id])
      assert.ok(current.deployments.some(item => item.requestId === validation.id), 'the next dedicated validation upgrade is admitted independently')
      await controller.close(); Object.assign(current, JSON.parse(JSON.stringify(current))); controller = make()
      assert.deepEqual(current.deployments[0], frozen)
      const followup = await controller.preview({ scope: 'server', nodeIds: [], targets: [], allLatest: true }, 'admin')
      assert.ok(followup.plan, 'a restored Control can plan again without discarding the old client')
    } finally {
      if (http) { http.closeAllConnections(); await new Promise<void>((resolve, reject) => http!.close(error => error ? reject(error) : resolve())) }
      await controller?.close(); await remote?.close(); await service?.close(); await telemetry.shutdown(); await rm(root, { recursive: true, force: true })
    }
  }
})

caseTest('server installation preparation does not acquire a hold after failed preflight', {
  category: 'unit', reason: 'Exercises the production prepare boundary under its real kernel lock; an actual thrown preflight error must not send any Control hold mutation or leave an installation transaction.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'installation-hold-preflight-')), state = join(root, 'state')
  await mkdir(state)
  let commands = 0
  try {
    const failure = new Error('injected database or ingress preflight failure')
    await assert.rejects(prepareBusinessInstallation({ root, state, selectionId: 'b'.repeat(64), command: async () => { commands++; throw new Error('preflight must precede Control hold commands') } }, async () => { throw failure }), error => error === failure)
    assert.equal(commands, 0, 'failed preparation cannot acquire, cancel or reconcile an installation hold')
    assert.deepEqual(await readdir(state), [])
    const unlock = await acquireFileLock(join(root, '.server-install.lock'))
    await unlock()
  } finally { await rm(root, { recursive: true, force: true }) }
})

caseTest('another preparation cannot take a live task hold between successful prepare and installer entry', {
  category: 'unit', reason: 'Reproduces two real prepare calls separated by the released installer lock, with no transaction directory; the second task must not steal the first hold or invalidate the installer admission guard.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'installation-hold-live-task-')), state = join(root, 'state'), file = join(state, 'control', 'server.json')
  await mkdir(join(state, 'control'), { recursive: true })
  const owner = { candidateId: 'a'.repeat(64), createdBy: 'original-admin', createdAt: '2026-01-01T00:00:00.000Z' }
  let hold: typeof owner | undefined
  const mutations: string[] = []
  const save = () => writeFile(file, JSON.stringify({ mainDeploymentHold: hold, deployments: [], deploymentPreviews: [] }))
  const command = async (args: string[]) => {
    if (args[0] === 'server') return { deploymentCapabilities: { requestIdentity: true, serverInstallationHold: true } }
    if (args[1] === 'main-hold-status') return { hold: hold ? structuredClone(hold) : null, deployments: [] }
    const action = args[args.indexOf('--action') + 1]!, candidateId = args[args.indexOf('--candidate') + 1]!
    mutations.push(action)
    if (action !== 'acquire' || candidateId !== owner.candidateId) throw new Error('the second task cannot mutate the existing hold')
    hold ??= structuredClone(owner)
    await save()
    return { candidateId, held: true }
  }
  const first = { root, state, selectionId: owner.candidateId, command }
  try {
    await save()
    assert.deepEqual(await prepareBusinessInstallation(first, async () => ({ server: 'install' })), { server: 'install' })
    const unlock = await acquireFileLock(join(root, '.server-install.lock'))
    await unlock()
    assert.deepEqual((await serverInstallStatus(root, state)).transactions, [], 'the first task has not entered its installer yet')
    const bytes = await readFile(file)
    let secondPrepared = false
    await assert.rejects(prepareBusinessInstallation({ ...first, selectionId: 'b'.repeat(64) }, async () => {
      secondPrepared = true
      return { server: 'install' }
    }), /another task owns this installation.*absence of an installer transaction does not prove/)
    assert.equal(secondPrepared, true, 'successful independent preflight still cannot transfer the original ownership')
    assert.deepEqual(await readFile(file), bytes)
    assert.deepEqual(mutations, ['acquire'])
    assert.deepEqual(await assertHostInstallationHold(state, owner.candidateId), owner, 'the legitimate first installer retains its exact admission proof')
    assert.deepEqual(await prepareBusinessInstallation(first, async () => ({ server: 'install' })), { server: 'install' })
    assert.deepEqual(await assertHostInstallationHold(state, owner.candidateId), owner, 'the original task can retry without changing ownership')
  } finally { await rm(root, { recursive: true, force: true }) }
})

caseTest('server installation preparation refuses active installers and unproven original task state', {
  category: 'unit', reason: 'Runs production file locks, recovery status and original Control checkpoint validation against disk; pending transactions, active or queued server work, mismatched ownership, missing checkpoints and another task hold fail without any hold mutation.',
}, async () => {
  const selectionId = 'b'.repeat(64), original = { candidateId: 'a'.repeat(64), createdBy: 'original-admin', createdAt: '2026-01-01T00:00:00.000Z' }
  for (const failure of ['locked', 'transaction', 'late-transaction', 'owner', 'active-server', 'queued-server', 'checkpoint', 'unknown-task'] as const) {
    const root = await mkdtemp(join(tmpdir(), 'installation-hold-guard-')), state = join(root, 'state'), file = join(state, 'control', 'server.json')
    await mkdir(join(state, 'control'), { recursive: true })
    const stored = { mainDeploymentHold: original, deployments: [], deploymentPreviews: [] } as Record<string, unknown>
    if (failure === 'owner') stored.mainDeploymentHold = { ...original, createdBy: 'different-admin' }
    if (failure === 'active-server') stored.deployments = [{ plan: { hosts: [{ nodeId: 'server', role: 'server' }] }, hosts: [{ nodeId: 'server', phase: 'switching' }] }]
    if (failure === 'queued-server') stored.deploymentPreviews = [{ authorizedAt: '2026-01-01T00:00:00.000Z', desiredTargets: [{ nodeId: 'server', targets: [{ componentId: 'service', version: '2.0.0' }] }] }]
    if (failure === 'checkpoint') {
      delete stored.deployments; delete stored.deploymentPreviews
      stored.deploymentSnapshot = { slot: 0, sha256: 'c'.repeat(64) }
    }
    await writeFile(file, JSON.stringify(stored))
    const bytes = await readFile(file), mutations: string[] = []
    let prepared = 0, unlock: (() => Promise<void>) | undefined
    const command = async (args: string[]) => {
      if (args[0] === 'server') return { deploymentCapabilities: { requestIdentity: true, serverInstallationHold: true } }
      if (args[1] === 'main-hold-status') return { hold: structuredClone(original), deployments: [] }
      mutations.push(args[args.indexOf('--action') + 1]!)
      throw new Error('unproven original task must not reach a hold mutation')
    }
    try {
      if (failure === 'locked') unlock = await acquireFileLock(join(root, '.server-install.lock'))
      if (failure === 'transaction') await mkdir(join(state, '.server-install-original'), { mode: 0o700 })
      const errors = { locked: /lock failed/, transaction: /requires recovery.*\.server-install-original/, 'late-transaction': /requires recovery.*\.server-install-original/,
        owner: /hold identity changed/, 'active-server': /no active or queued server deployment/, 'queued-server': /no active or queued server deployment/,
        checkpoint: /committed deployment snapshot is unavailable/, 'unknown-task': /another task owns this installation/ }
      await assert.rejects(prepareBusinessInstallation({ root, state, selectionId, command }, async () => {
        prepared++
        if (failure === 'late-transaction') await mkdir(join(state, '.server-install-original'), { mode: 0o700 })
        return { server: 'retain' }
      }), errors[failure])
      assert.equal(prepared, ['locked', 'transaction'].includes(failure) ? 0 : 1, failure)
      assert.deepEqual(await readFile(file), bytes, 'rejected reconciliation cannot edit original Control state')
      assert.deepEqual(mutations, [], 'no cancel or replacement-source request is permitted')
    } finally { await unlock?.(); await rm(root, { recursive: true, force: true }) }
  }
})

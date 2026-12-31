// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { assertRegistrationCleanupReady, loadRegistrationCredentials, saveRegistrationCredentials, assertWithdrawnPreviewRejection, probe } from '../../../../../engineering/tests/system/release/mac-test-release-e2e.js'
import { caseTest, checkpoint } from '../../../../../engineering/testing/flow-test.js'
import { assertArchivedInstallations, bootstrapAccount, cleanupRestorationBaseline, evidenceSummary, ownedRunningDeployments, parseArgs, recordOwnedDeployment, serverComponents } from '../../../../../engineering/tests/system/release/mac-test-release-e2e.js'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { chmod, mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { closeTestServer } from '../../../../../engineering/testing/http-server.js'

caseTest('release probes refresh expired sessions explicitly and preserve account and device identity', { category: 'harness', reason: 'A real release and rollback exceeded the 15 minute access-token lifetime; probes must refresh proactively without retrying failed business calls.' }, async test => {
  const root = await mkdtemp(join(tmpdir(), 'icode-release-e2e-session-'))
  const cleanups: Array<() => Promise<unknown> | unknown> = [() => rm(root, { recursive: true, force: true })]
  test.after(async () => {
    const errors: unknown[] = []
    for (const cleanup of [...cleanups].reverse()) {
      try { await cleanup() } catch (error) { errors.push(error) }
    }
    if (errors.length === 1) throw errors[0]
    if (errors.length > 1) throw new AggregateError(errors, 'release e2e session cleanup failed')
  })
  const account = { userId: 'owned-user', username: 'owned-user' }
  let fault = '', fresh = false
  const calls: string[] = []
  const server = createServer(async (request, response) => {
    if (request.url === '/api/components') {
      response.setHeader('content-type', 'application/json')
      return response.end(JSON.stringify({ components: [{ id: 'team-collaboration', version: fault === 'wrong-client-version' ? 'wrong' : 'client-version', health: 'healthy' }] }))
    }
    let body = ''
    for await (const chunk of request) body += chunk
    const input = JSON.parse(body)
    response.setHeader('content-type', 'application/json')
    if (request.url?.includes('/account-access/')) {
      calls.push(input.action)
      if (input.action === 'status') return response.end(JSON.stringify({ result: { account } }))
      if (input.action !== 'refresh') { response.statusCode = 400; return response.end('{}') }
      if (fault === 'refresh-failed') { response.statusCode = 503; return response.end('{}') }
      fresh = true
      return response.end(JSON.stringify({ result: { account: fault === 'foreign-account' ? { ...account, userId: 'foreign' } : account,
        device: { nodeId: fault === 'foreign-device' ? 'foreign' : 'owned-node', bound: fault !== 'unbound' } } }))
    }
    calls.push('probe')
    if (!fresh || fault === 'business-failed') { response.statusCode = 401; return response.end('{}') }
    response.end(JSON.stringify({ result: { available: true, version: fault === 'wrong-server-version' ? 'wrong' : 'server-version', userId: fault === 'wrong-server-user' ? 'foreign' : account.userId } }))
  }).listen(0, '127.0.0.1')
  await once(server, 'listening')
  cleanups.push(() => closeTestServer(server))
  const address = server.address()
  checkpoint.ok(address && typeof address === 'object')
  await mkdir(join(root, 'state'))
  await writeFile(join(root, 'state/client.env'), `ICODE_CORE_PORT=${address.port}\nICODE_LOCAL_CREDENTIAL=fixture-local-credential\n`)
  const options = parseArgs(['upgrade', '--control-cli', '/tmp/control-cli', '--context', 'test', '--client-root', root,
    '--client-id', 'owned-node', '--evidence-file', join(root, 'evidence.json'), '--confirm-test-mutations'])
  const result = await probe(options, 'client-version', 'server-version', account)
  checkpoint.equal((result.value as { result: { version: string } }).result.version, 'server-version')
  checkpoint.deepEqual(calls, ['status', 'refresh', 'probe'])
  for (fault of ['refresh-failed', 'foreign-account', 'foreign-device', 'unbound']) {
    fresh = false; calls.length = 0
    await checkpoint.rejects(probe(options, 'client-version', 'server-version', account), /probe account refresh/)
    checkpoint.deepEqual(calls, ['status', 'refresh'], 'failed refresh cannot reach the business operation')
  }
  for (fault of ['wrong-client-version', 'wrong-server-version', 'wrong-server-user']) {
    fresh = false; calls.length = 0
    await checkpoint.rejects(probe(options, 'client-version', 'server-version', account), /business probe did not/)
    checkpoint.deepEqual(calls, fault === 'wrong-client-version' ? ['status', 'refresh'] : ['status', 'refresh', 'probe'])
  }
  fault = 'business-failed'; fresh = false; calls.length = 0
  await checkpoint.rejects(probe(options, 'client-version', 'server-version', account), /business probe failed with HTTP 401/)
  checkpoint.deepEqual(calls, ['status', 'refresh', 'probe'], 'a rejected business operation is never replayed')
})

caseTest('macOS release account checks survive a synchronous deployment wait past the idle connection lifetime', { category: 'harness', reason: 'Real cleanup hit EPIPE when a long synchronous Control CLI wait prevented processing closure of a pooled local account connection.' }, async test => {
  const root = await mkdtemp(join(tmpdir(), 'icode-release-e2e-idle-'))
  const cleanups: Array<() => Promise<unknown> | unknown> = [() => rm(root, { recursive: true, force: true })]
  test.after(async () => {
    const errors: unknown[] = []
    for (const cleanup of [...cleanups].reverse()) {
      try { await cleanup() } catch (error) { errors.push(error) }
    }
    if (errors.length === 1) throw errors[0]
    if (errors.length > 1) throw new AggregateError(errors, 'release e2e idle cleanup failed')
  })
  let calls = 0
  const server = createServer((request, response) => {
    request.resume()
    request.on('end', () => {
      calls++
      response.setHeader('content-type', 'application/json')
      response.end(JSON.stringify({ result: { account: null } }))
      if (request.headers.connection !== 'close') setTimeout(() => request.socket.destroy(), 200)
    })
  })
  server.keepAliveTimeout = 60_000
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  cleanups.push(() => closeTestServer(server))
  const address = server.address()
  checkpoint.ok(address && typeof address === 'object')
  await mkdir(join(root, 'state'))
  await writeFile(join(root, 'state/client.env'), `ICODE_CORE_PORT=${address.port}\nICODE_LOCAL_CREDENTIAL=fixture-local-credential\n`)
  const driver = new URL('../../../../../engineering/tests/system/release/mac-test-release-e2e.ts', import.meta.url).href
  const script = `
    import { accountCall } from ${JSON.stringify(driver)};
    import { spawnSync } from 'node:child_process';
    const options = { clientRoot: ${JSON.stringify(root)} };
    const first = await accountCall(options, { action: 'status' });
    await new Promise(resolve => setImmediate(resolve));
    const waited = spawnSync(process.execPath, ['-e', 'setTimeout(() => {}, 3000)']);
    if (waited.status !== 0) throw new Error('deployment wait fixture failed');
    const second = await accountCall(options, { action: 'status' });
    console.log(JSON.stringify([first, second]));
  `
  const result = await promisify(execFile)(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', script], { timeout: 15_000 })
  checkpoint.deepEqual(JSON.parse(result.stdout), [{ status: 200, body: { result: { account: null } } }, { status: 200, body: { result: { account: null } } }])
  checkpoint.equal(calls, 2, 'each logical check sends exactly one request')
})

caseTest('macOS test release driver requires explicit isolated identities and mutation confirmation', { category: 'harness', reason: 'Validates the production-like test driver command contract without changing the shared test environment.' }, async () => {
  const common = ['--control-cli', '/tmp/control-cli', '--context', 'test', '--client-root', '/tmp/isolated-client', '--client-id', 'mac-node', '--evidence-file', '/tmp/evidence.json']
  const preflight = parseArgs(['preflight', ...common])
  checkpoint.equal(preflight.command, 'preflight')
  checkpoint.equal(preflight.confirmMutations, false)
  checkpoint.equal(preflight.clientComponent, 'team-collaboration')
  checkpoint.equal(preflight.serverComponent, 'team-collaboration-server')

  const runCommon = ['--control-cli', '/tmp/control-cli', '--context', 'test', '--evidence-file', '/tmp/evidence.json']
  const run = parseArgs(['run', ...runCommon, '--release-ref', 'dev/example/release-e2e', '--test-iteration', '17',
    '--baseline-client-version', '1.0.0-test.16', '--baseline-server-version', '1.0.0-test.16', '--confirm-test-mutations'])
  checkpoint.equal(run.confirmMutations, true)
  checkpoint.equal(run.includePlatformUpgrade, false)
  checkpoint.equal(run.testIteration, 17)
  checkpoint.equal(run.baselineClientVersion, '1.0.0-test.16')
  checkpoint.equal(run.clientRoot, '')
  checkpoint.equal(run.clientId, '')
  checkpoint.throws(() => parseArgs(['run', ...runCommon, '--test-iteration', '0']), /positive integer/)
  checkpoint.throws(() => parseArgs(['run', ...common]), /creates a fresh isolated client/)
  checkpoint.throws(() => parseArgs(['upgrade', ...common, '--target-client-version', 'latest']), /exact version/)
  checkpoint.throws(() => parseArgs(['preflight', ...common, '--client-id', 'other']), /duplicate option/)
  checkpoint.throws(() => parseArgs(['run', ...runCommon, '--release-ref', 'dev/example/release-e2e', '--test-iteration', '18']), /baseline-client-version is required/)
  checkpoint.equal(parseArgs(['run', ...runCommon, '--release-ref', 'dev/example/release-e2e', '--test-iteration', '18', '--baseline-client-version', '1.0.0-test.16', '--baseline-server-version', '1.0.0-test.16', '--include-platform-upgrade']).includePlatformUpgrade, true)
})

caseTest('macOS test release evidence summary omits probe payloads and exposes correlation identities', { category: 'harness', reason: 'Ensures persisted test evidence can be summarized without emitting local credentials or business payloads.' }, async () => {
  const summary = evidenceSummary({
    schemaVersion: 1, startedAt: '2026-09-18T00:00:00.000Z', updatedAt: '2026-09-18T00:10:00.000Z', sourceCommit: 'a'.repeat(40), actionsRunId: 123,
    cli: { path: '/tmp/control-cli', context: 'test' }, client: { id: 'mac-node', root: '/tmp/client' },
    components: { client: 'team-collaboration', server: 'team-collaboration-server', accountClient: 'account-access', accountServer: 'account-access-server', clientCore: 'client-core', controlHost: 'control-host', businessHost: 'business-host' }, catalogRevisions: ['b'.repeat(64)],
    target: {
      client: { componentId: 'team-collaboration', version: '1.0.0-test.17', sha256: 'c'.repeat(64) },
      server: { componentId: 'team-collaboration-server', version: '1.0.0-test.17', sha256: 'd'.repeat(64) },
      accountClient: { componentId: 'account-access', version: '1.0.0-test.17', sha256: 'f'.repeat(64) },
      accountServer: { componentId: 'account-access-server', version: '1.0.0-test.17', sha256: '0'.repeat(64) },
      clientCore: { componentId: 'client-core', version: '1.0.0-test.17', sha256: '3'.repeat(64) },
      controlHost: { componentId: 'control-host', version: '2.0.0-test.17', sha256: '1'.repeat(64) },
      businessHost: { componentId: 'business-host', version: '2.0.0-test.17', sha256: '2'.repeat(64) },
    },
    upgrade: { previewId: 'preview', planId: 'plan', phases: [{ nodeId: 'mac-node', phase: 'completed' }, { nodeId: 'server', phase: 'completed' }],
      probeTraceId: 'e'.repeat(32), operationId: 'operation', telemetryRecords: 8, evidenceRecords: 2, relatedProblems: 0,
      probe: { result: { token: 'must-not-be-summarized' } } },
  }) as Record<string, unknown>
  checkpoint.equal(summary.actionsRunId, 123)
  checkpoint.equal(JSON.stringify(summary).includes('must-not-be-summarized'), false)
  checkpoint.match(String(summary.evidenceFileSha256), /^[a-f0-9]{64}$/)
})

caseTest('macOS test release rejects damaged server baselines before account registration', { category: 'harness', reason: 'Prevents unattended runs from creating an account when an installed server component cannot participate in a frozen rollback plan.' }, () => {
  const installed = [{ id: 'data-platform-server', version: '0.0.1-test.1', health: 'healthy',
    installation: { version: '0.0.1-test.1', artifactSha256: 'a'.repeat(64), enabled: true } }]
  checkpoint.throws(() => assertArchivedInstallations(installed, { releases: [] }), /exact archived release: data-platform-server@0.0.1-test.1/)
  checkpoint.throws(() => assertArchivedInstallations(installed, { releases: [{ componentId: 'data-platform-server', version: '0.0.1-test.1', sha256: 'b'.repeat(64) }] }), /exact archived release/)
  assertArchivedInstallations(installed, { releases: [{ componentId: 'data-platform-server', version: '0.0.1-test.1', sha256: 'a'.repeat(64) }] })
})

caseTest('macOS test release preflight checks only currently installed server components', { category: 'harness', reason: 'Historical deployment results in the server overview are evidence, not current installations that must remain catalog-eligible.' }, () => {
  const current = { id: 'account-access-server', version: '1.0.0-test.17', installation: { version: '1.0.0-test.17', artifactSha256: 'a'.repeat(64) } }
  const historical = { id: 'account-access-server', version: '0.0.3-test.1', installation: { version: '0.0.3-test.1', artifactSha256: 'b'.repeat(64) } }
  checkpoint.deepEqual(serverComponents({ components: [current], batches: [{ deployments: [{ result: historical }] }] }), [current])
})

caseTest('macOS test release run ownership is idempotent and cleanup refuses foreign active deployments', { category: 'harness', reason: 'Proves interrupted retries retain one resource owner and never settle historical or concurrent work by scanning the environment.' }, () => {
  const run = { id: '11111111-1111-4111-8111-111111111111', owner: 'mac-test-release-e2e' as const, status: 'running' as const, checkpoints: [] }
  const evidence = { run, ownedDeployments: [] as Array<{ purpose: string; previewId: string; planId?: string; terminal?: boolean }> }
  recordOwnedDeployment(evidence, 'upgrade', 'preview-owned', 'plan-owned')
  recordOwnedDeployment(evidence, 'upgrade', 'preview-owned', 'plan-owned', true)
  checkpoint.deepEqual(evidence.ownedDeployments, [{ purpose: 'upgrade', previewId: 'preview-owned', planId: 'plan-owned', terminal: true }])
  checkpoint.throws(() => recordOwnedDeployment(evidence, 'rollback', 'preview-owned', 'plan-owned'), /ownership changed/)
  checkpoint.throws(() => recordOwnedDeployment(evidence, 'upgrade', 'preview-owned', 'plan-other'), /ownership changed/)
  const historical = { requestId: 'historical', plan: { id: 'plan-historical', hosts: [{ nodeId: 'mac-node' }] }, hosts: [{ nodeId: 'mac-node', phase: 'completed' }] }
  const owned = { requestId: 'preview-owned', plan: { id: 'plan-owned', hosts: [{ nodeId: 'mac-node' }] }, hosts: [{ nodeId: 'mac-node', phase: 'switching' }] }
  checkpoint.deepEqual(ownedRunningDeployments(evidence, [historical, owned], 'mac-node'), [owned])
  const serverOwned = { requestId: 'preview-owned', plan: { id: 'plan-owned', hosts: [{ nodeId: 'server' }] }, hosts: [{ nodeId: 'server', phase: 'installing' }] }
  checkpoint.deepEqual(ownedRunningDeployments(evidence, [historical, serverOwned], 'mac-node'), [serverOwned])
  const foreign = { requestId: 'preview-foreign', plan: { id: 'plan-foreign', hosts: [{ nodeId: 'mac-node' }] }, hosts: [{ nodeId: 'mac-node', phase: 'preparing' }] }
  checkpoint.throws(() => ownedRunningDeployments(evidence, [historical, foreign], 'mac-node'), /not owned by run 11111111/)
  const foreignServer = { requestId: 'preview-foreign-server', plan: { id: 'plan-foreign-server', hosts: [{ nodeId: 'server' }] }, hosts: [{ nodeId: 'server', phase: 'switching' }] }
  checkpoint.throws(() => ownedRunningDeployments(evidence, [historical, foreignServer], 'mac-node'), /not owned by run 11111111/)
})

caseTest('macOS test release cleanup restores the pre-run identity and Host baseline after an upgrade', { category: 'harness', reason: 'Prevents a completed E2E run from preserving its temporary target versions as the shared test-environment baseline.' }, () => {
  const accountServer = { id: 'account-access-server', version: '1.0.0-test.17', health: 'healthy',
    installation: { version: '1.0.0-test.17', artifactSha256: 'a'.repeat(64), enabled: true } }
  const hosts = { control: { version: '1.0.1-test.21', sha256: 'b'.repeat(64) }, business: { version: '1.0.0-test.21', sha256: 'c'.repeat(64) } }
  const server = { id: 'team-collaboration-server', version: '1.0.0-test.16', health: 'healthy', installation: { version: '1.0.0-test.16', artifactSha256: 'd'.repeat(64) } }
  const restored = cleanupRestorationBaseline({ baseline: { client: null, server, accountClient: null, accountServer, hosts },
    upgrade: { previewId: 'preview', phases: [], probeTraceId: 'trace', operationId: 'operation', telemetryRecords: 1, evidenceRecords: 1, relatedProblems: 0, probe: null } })
  checkpoint.deepEqual(restored, { server, accountServer, hosts })
  checkpoint.deepEqual(cleanupRestorationBaseline({ cleanupBaseline: restored,
    baseline: { client: null, server: { ...server, version: '1.0.0-test.18' }, accountClient: null, accountServer, hosts } }), { server, accountServer, hosts })
  checkpoint.equal(cleanupRestorationBaseline({ baseline: { client: null, server: null, accountClient: null, accountServer, hosts } }), undefined)
})

caseTest('macOS test release bootstrap recovers an account identity after the registration response is lost', { category: 'harness', reason: 'Proves unattended cleanup retains the exact account identity when registration commits before the local HTTP response is observed.' }, async test => {
  const root = await mkdtemp(join(tmpdir(), 'icode-release-e2e-bootstrap-'))
  const cleanups: Array<() => Promise<unknown> | unknown> = [() => rm(root, { recursive: true, force: true })]
  test.after(async () => {
    const errors: unknown[] = []
    for (const cleanup of [...cleanups].reverse()) {
      try { await cleanup() } catch (error) { errors.push(error) }
    }
    if (errors.length === 1) throw errors[0]
    if (errors.length > 1) throw new AggregateError(errors, 'release e2e bootstrap cleanup failed')
  })
  const nodeId = '11111111-1111-4111-8111-111111111111'
  const userId = '22222222-2222-4222-8222-222222222222'
  const username = 'release-e2e-response-loss'
  let calls = 0
  const server = createServer(async (request, response) => {
    const body = await new Promise<string>(resolve => { let value = ''; request.on('data', chunk => { value += chunk }); request.on('end', () => resolve(value)) })
    const input = JSON.parse(body) as { action: string }
    calls++
    if (input.action === 'register') return request.socket.destroy()
    response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ result: { account: { userId, username } } }))
  }).listen(0, '127.0.0.1')
  await once(server, 'listening')
  cleanups.push(() => closeTestServer(server))
  const address = server.address()
  checkpoint.ok(address && typeof address === 'object')
  await mkdir(join(root, 'state'))
  await writeFile(join(root, 'state/client.env'), [
    'ICODE_PROFILE=test', `ICODE_PENDING_NODE_ID=${nodeId}`, `ICODE_CORE_PORT=${address.port}`,
    `ICODE_LOCAL_CREDENTIAL=${'a'.repeat(43)}`, 'ICODE_INSTALL_INSTANCE=release-e2e-test',
  ].join('\n'))
  const evidenceFile = join(root, 'evidence.json')
  const options = parseArgs(['bootstrap', '--control-cli', '/tmp/control-cli', '--context', 'test', '--client-root', root, '--client-id', nodeId,
    '--evidence-file', evidenceFile, '--confirm-test-mutations'])
  const evidence = { schemaVersion: 1, startedAt: new Date().toISOString(), updatedAt: new Date().toISOString(), cli: { path: options.controlCli, context: 'test' },
    client: { id: nodeId, root }, components: { client: options.clientComponent, server: options.serverComponent, accountClient: options.accountClientComponent,
      accountServer: options.accountServerComponent, clientCore: 'client-core', controlHost: 'control-host', businessHost: 'business-host' }, catalogRevisions: [] }
  await checkpoint.rejects(bootstrapAccount(options, evidence as never, { username, password: 'strong-one-time-password' }), /fetch failed/)
  const stored = JSON.parse(await readFile(evidenceFile, 'utf8')) as { account?: { userId?: string; username?: string } }
  checkpoint.deepEqual(stored.account, { userId, username })
  checkpoint.equal(calls, 2)
  const credentials = loadRegistrationCredentials(options, evidence as never)!
  checkpoint.deepEqual(credentials, { userId, username, password: 'strong-one-time-password' })
  checkpoint.equal((await stat(`${evidenceFile}.account-secret.json`)).mode & 0o777, 0o600)
  checkpoint.throws(() => saveRegistrationCredentials(options, evidence as never, { username, password: 'replacement-password' }), /EEXIST/)
  checkpoint.throws(() => loadRegistrationCredentials({ ...options, clientId: 'foreign-node' }, evidence as never), /ownership mismatch/)
  checkpoint.throws(() => loadRegistrationCredentials(options, { ...evidence, run: { id: 'foreign-run' } } as never), /ownership mismatch/)
  checkpoint.throws(() => assertRegistrationCleanupReady(undefined, credentials), /retain the isolated client and private credentials/)
  checkpoint.doesNotThrow(() => assertRegistrationCleanupReady(stored.account as never, credentials))
  await chmod(`${evidenceFile}.account-secret.json`, 0o644)
  checkpoint.throws(() => loadRegistrationCredentials(options, evidence as never), /private regular file/)
})

caseTest('withdrawal verification rejects CLI and transport failures as evidence of release ineligibility', { category: 'harness', reason: 'Only the server rejection for an exact withdrawn target can prove a negative deployment preview.' }, () => {
  const targets = [{ componentId: 'sample', version: '1.0.0-test.42' }]
  assertWithdrawnPreviewRejection({ status: 1, stderr: JSON.stringify({ error: 'eligible deployment release missing: sample' }) }, targets)
  for (const error of ['unknown option: --auto-confirm-core', 'fetch failed', 'deployment device not found', 'eligible deployment release missing: another']) {
    checkpoint.throws(() => assertWithdrawnPreviewRejection({ status: 1, stderr: JSON.stringify({ error }) }, targets), /unexpected reason/)
  }
  checkpoint.throws(() => assertWithdrawnPreviewRejection({ status: 0, stderr: '' }, targets), /remained eligible/)
  checkpoint.throws(() => assertWithdrawnPreviewRejection({ status: 1, stderr: '<html>bad gateway</html>' }, targets))
})

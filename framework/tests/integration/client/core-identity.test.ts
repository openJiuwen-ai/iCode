// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { readPlatformUiHostCapabilities } from '../../../client/installation/src/platform-component-store.js'
import { installClientPlatformFixture } from '../../../../engineering/testing/client-platform-fixture.js'
import { SUPPORTED_UI_API_VERSIONS } from '../../../client/ui/src/contracts/ui.js'
import { uiApiHostComponentIds } from '../../../../engineering/release/contracts/ui-api.js'
import { createPluginIsolationObservation } from '../../../../observability/telemetry/src/adapters/plugin-isolation.js'
import { createClientInstallationServices } from '../../../client/plugins/src/installation-services.js'
import { caseTest, flowTest, type Assertions } from '../../../../engineering/testing/flow-test.js'
import { configureGroupAdministrators, testPgOptions, resetPluginStores } from '../../../../engineering/testing/service-pg.js'
import { bindObservedOperation } from '../../../../engineering/testing/observed-operation-flow.js'
import { traceHeaders } from '../../../../observability/telemetry/src/telemetry.js'
import { checkpoint } from '../../../../engineering/testing/flow-test.js'
import { generateKeyPairSync } from 'node:crypto'
import { createServer } from 'node:http'
import { mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

import { Context } from '@deepseek-ai/cordis'
import { BundleHost } from '../../../client/plugins/src/bundle-host.js'
import { startCore, type CoreRuntime } from '../../../client/core/src/runtime.js'
import { createBusinessHost } from '../../../service/business-host/src/runtime/server.js'
import { packTeamGroups } from '../../../../business/foundation/team-groups/src/client/pack.js'
import { packTeamGroupsService } from '../../../../business/foundation/team-groups/src/service/pack.js'
import { packAccountAccess } from '../../../../business/foundation/account-access/src/client/pack.js'
import { packAccountService } from '../../../../business/foundation/account-access/src/service/pack.js'
import { setupTelemetry } from '../../../../observability/telemetry/src/telemetry.js'
import { sha256, signRelease } from '../../../../engineering/release/src/releases.js'
import type { ReleaseManifest } from '../../../../engineering/release/contracts/releases.js'
import type { TelemetryRecord } from '../../../../observability/telemetry/contracts/evidence.js'
import declaredVersions from '../../../../engineering/release/versions.json' with { type: 'json' }
import { closeTestServer } from '../../../../engineering/testing/http-server.js'

const keys = generateKeyPairSync('ed25519', { publicKeyEncoding: { type: 'spki', format: 'pem' }, privateKeyEncoding: { type: 'pkcs8', format: 'pem' } })

caseTest('Installed Core rejects source UI host capability overrides', { category: 'harness', reason: 'Source development capability declarations must never replace installed artifact verification.' }, async () => {
  const previousRoot = process.env.ICODE_INSTALL_ROOT
  const previousData = process.env.ICODE_DATA_DIR
  const root = await mkdtemp(join(tmpdir(), 'icode-installed-ui-admission-'))
  let called = false
  try {
    process.env.ICODE_INSTALL_ROOT = root
    delete process.env.ICODE_DATA_DIR
    await checkpoint.rejects(startCore({ credential: 'source-admission-test', sourceUiHostCapabilities: () => { called = true; return [] } }), /Source UI host capabilities require an uninstalled source Core/)
    checkpoint.equal(called, false)
    await checkpoint.rejects(startCore({ credential: 'source-admission-test', sourceLauncher: { root, profile: 'source', commandPath: join(root, 'source-cli'), invocation: { command: process.execPath, args: [] } } }), /Source CLI launcher requires an uninstalled source Core/)
  } finally {
    if (previousRoot === undefined) delete process.env.ICODE_INSTALL_ROOT
    else process.env.ICODE_INSTALL_ROOT = previousRoot
    if (previousData === undefined) delete process.env.ICODE_DATA_DIR
    else process.env.ICODE_DATA_DIR = previousData
    await rm(root, { recursive: true, force: true })
  }
})

flowTest('Core identity plugin keeps user tokens local and restores direct business access without Control', { category: 'business' }, async flow => {
  const root = await mkdtemp(join(tmpdir(), 'icode-core-identity-'))
  const records: TelemetryRecord[] = []
  const observed = bindObservedOperation(flow, () => records, { name: 'core.local_api', componentId: 'client-core', terminal: 'ok', checkpoints: {
    installed: { event: 'http.request.result', attributes: { 'http.response.status_code': 200 } },
  } })
  await observed.checkpoint('installed', async (checkpoint: Assertions) => {
  await resetPluginStores()
  const business = await createBusinessHost({ dataDir: join(root, 'service'), publicKey: keys.publicKey, token: 'management', callToken: 'trusted-service', authorizerComponentId: 'account-access-server', pg: testPgOptions() })
  const traffic: Array<{ path: string; body: string }> = []
  const daemon = createServer(async (request, response) => {
    let body = ''
    for await (const chunk of request) body += chunk
    traffic.push({ path: request.url!, body })
    response.setHeader('content-type', 'application/json')
    response.end('{}')
  })
  await new Promise<void>(resolve => daemon.listen(0, '127.0.0.1', resolve))
  const daemonUrl = `http://127.0.0.1:${(daemon.address() as { port: number }).port}`
  let core: CoreRuntime | undefined
  const dataDir = join(root, 'core')
  const file = join(dataDir, 'plugins/account-access/data/session.json')
  const call = async (input: unknown, credential = 'local') => {
    const response = await fetch(`http://127.0.0.1:${core!.port}/api/bundles/account-access/call`, {
      method: 'POST', headers: { authorization: `Bearer ${credential}`, 'content-type': 'application/json' }, body: JSON.stringify(input),
    })
    return { status: response.status, body: await response.json() }
  }
  const start = (businessUrl?: string) => startCore({ credential: 'local', dataDir, daemonUrl, businessUrl, recordTelemetry: record => records.push(record) })
  try {
    await installClientPlatformFixture(dataDir, {}, Object.fromEntries(uiApiHostComponentIds.map(id => [id, [...SUPPORTED_UI_API_VERSIONS]])))
    const accountServerVersion = declaredVersions.components['account-access-server']
    const teamGroupsVersion = declaredVersions.components['team-groups']
    const teamGroupsServerVersion = declaredVersions.components['team-groups-server']
    const accountClientVersion = declaredVersions.components['account-access']
    const serverFile = join(root, 'server-artifact.json')
    await packAccountService(accountServerVersion, serverFile)
    const bytes = await readFile(serverFile)
    const release: ReleaseManifest = { componentId: 'account-access-server', version: accountServerVersion, hostApi: 'server-v3', type: 'feature', publisher: 'test', artifact: 'artifact.json', sha256: sha256(bytes), signature: signRelease(keys.privateKey, 'account-access-server', accountServerVersion, sha256(bytes)) }
    const applied = await fetch(`${business.url}/components/apply`, { method: 'POST', headers: { authorization: 'Bearer management', 'content-type': 'application/json' }, body: JSON.stringify({ release, artifact: bytes.toString('base64') }) })
    checkpoint.equal(applied.status, 200, await applied.text())
    const groupArtifact = await packTeamGroups(teamGroupsVersion, join(root, 'groups-client.json'))
    checkpoint.ok(groupArtifact.files['ui.js'].includes('/api/bundles/') && groupArtifact.files['ui.js'].includes('/call-bound'))
    checkpoint.ok(groupArtifact.files['ui.js'].includes('x-icode-expected-identity'), 'team pages bind every browser call to the captured account identity')
    checkpoint.ok(!groupArtifact.files['ui.js'].includes('/api/groups'))
    checkpoint.ok(!groupArtifact.files['ui.js'].includes('/api/users'))
    const groupFile = join(root, 'groups-server.json')
    await packTeamGroupsService(teamGroupsServerVersion, groupFile)
    const groupBytes = await readFile(groupFile)
    const groupRelease = { ...release, hostApi: 'server-v2', version: teamGroupsServerVersion, componentId: 'team-groups-server', dependencies: JSON.parse(groupBytes.toString('utf8')).dependencies, sha256: sha256(groupBytes), signature: signRelease(keys.privateKey, 'team-groups-server', teamGroupsServerVersion, sha256(groupBytes)) }
    const groupApplied = await fetch(`${business.url}/components/apply`, { method: 'POST', headers: { authorization: 'Bearer management', 'content-type': 'application/json' }, body: JSON.stringify({ release: groupRelease, artifact: groupBytes.toString('base64') }) })
    checkpoint.equal(groupApplied.status, 200, await groupApplied.text())
    const artifact = await packAccountAccess(accountClientVersion, join(root, 'client-artifact.json'))
    artifact.manifest.sourceKind = 'teams'
    checkpoint.equal(artifact.manifest.hostApi, '5')
    const noStorage = new Context()
    const observation = setupTelemetry({ serviceName: 'missing-storage-contract', emit: () => {} })
    observation.provide(noStorage)
    try {
      await checkpoint.rejects(new BundleHost(noStorage, createClientInstallationServices(undefined, undefined), createPluginIsolationObservation, 5_000, undefined, undefined, 30_000, undefined, () => readPlatformUiHostCapabilities(dataDir)).apply(artifact.manifest, join(root, 'not-even-readable')), /requires persistent plugin storage/)
    } finally {
      await noStorage.fiber.dispose()
      await observation.shutdown()
    }
    checkpoint.ok(!artifact.files['ui.js'].includes('/api/account/'))
    const directory = join(root, 'bundle')
    await mkdir(directory)
    await writeFile(join(directory, 'manifest.json'), JSON.stringify(artifact.manifest))
    await Promise.all(Object.entries(artifact.files).map(([name, contents]) => writeFile(join(directory, name), contents)))
    core = await start(business.url)
    const installed = await observed.run(() => {
      const headers = { authorization: 'Bearer local', 'content-type': 'application/json' }
      traceHeaders(headers)
      return fetch(`http://127.0.0.1:${core!.port}/api/bundles/apply`, { method: 'POST', headers, body: JSON.stringify({ manifest: artifact.manifest, artifactPath: directory }) })
    })
    checkpoint.equal(installed.status, 200, await installed.text())
    checkpoint.equal((await call({ action: 'status' })).body.result.account, null)
    checkpoint.equal((await call({ action: 'register', username: 'owner', password: 'owner-password' }, 'bad')).status, 401)
    const registered = await call({ action: 'register', username: 'owner', password: 'owner-password' })
    checkpoint.equal(registered.status, 200)
    const account = registered.body.result.account
    checkpoint.equal(account.username, 'owner')
    checkpoint.deepEqual(Object.keys(account).sort(), ['userId', 'username'])
    const identity = (await call({ action: 'request-identity' })).body.result
    const enterprise = async (componentId: string, expectedIdentity = identity, input: unknown = { action: 'enterprise', input: { action: 'get' } }) => {
      const response = await fetch(`http://127.0.0.1:${core!.port}/api/bundles/${componentId}/call-bound`, {
        method: 'POST', headers: { authorization: 'Bearer local', 'content-type': 'application/json', 'x-icode-expected-identity': JSON.stringify(expectedIdentity) }, body: JSON.stringify(input),
      })
      return { status: response.status, body: await response.json() }
    }
    const enterpriseState = await enterprise('account-access')
    checkpoint.equal(enterpriseState.status, 200)
    checkpoint.deepEqual(enterpriseState.body.result, { revision: 0, config: null, canManage: false, credentials: { login: false, directory: false } })
    const wrongBundle = await enterprise('account-access-server')
    checkpoint.equal(wrongBundle.status, 400)
    checkpoint.match(wrongBundle.body.error, /bundle account-access-server is not loaded/)
    const changedIdentity = await enterprise('account-access', { ...identity, subject: 'another-user' })
    checkpoint.equal(changedIdentity.status, 400)
    checkpoint.equal(changedIdentity.body.status, 409, 'Core JSON error body preserves upstream plugin error status')
    checkpoint.match(changedIdentity.body.error, /account-request-identity-changed/)
    const invalidEnterprise = await enterprise('account-access', identity, { action: 'enterprise', input: { action: 'get' }, token: 'forbidden' })
    checkpoint.equal(invalidEnterprise.status, 400)
    checkpoint.match(invalidEnterprise.body.error, /invalid enterprise command fields/)

    const groupDirectory = join(root, 'group-bundle')
    await mkdir(groupDirectory)
    await writeFile(join(groupDirectory, 'manifest.json'), JSON.stringify(groupArtifact.manifest))
    await Promise.all(Object.entries(groupArtifact.files).map(([name, contents]) => writeFile(join(groupDirectory, name), contents)))
    const groupInstalled = await fetch(`http://127.0.0.1:${core.port}/api/bundles/apply`, { method: 'POST', headers: { authorization: 'Bearer local', 'content-type': 'application/json' }, body: JSON.stringify({ manifest: groupArtifact.manifest, artifactPath: groupDirectory }) })
    checkpoint.equal(groupInstalled.status, 200, await groupInstalled.text())
    const groups = async (input: unknown) => {
      const response = await fetch(`http://127.0.0.1:${core!.port}/api/bundles/team-groups/call`, { method: 'POST', headers: { authorization: 'Bearer local', 'content-type': 'application/json' }, body: JSON.stringify(input) })
      return { status: response.status, body: await response.json() }
    }
    await configureGroupAdministrators(business.url, 'management', [account.userId])
    const createdGroup = await groups({ action: 'create', name: '独立业务群组' })
    checkpoint.equal(createdGroup.status, 200)
    const groupId = createdGroup.body.result.id
    checkpoint.equal(createdGroup.body.result.ownerUserId, account.userId)
    const ownerAddition = await groups({ action: 'add-member', groupId, userId: account.userId })
    checkpoint.match(ownerAddition.body.error, /business request failed \(403\)/, 'the owner never occupies a member row')
    const colleague = (await call({ action: 'register', username: 'colleague', password: 'colleague-password' })).body.result.account
    checkpoint.equal((await call({ action: 'login', username: 'owner', password: 'owner-password' })).status, 200, 'the client session returns to the group owner')
    await configureGroupAdministrators(business.url, 'management', [account.userId, colleague.userId])
    checkpoint.equal((await groups({ action: 'add-member', groupId, userId: colleague.userId })).status, 200)
    checkpoint.equal((await groups({ action: 'list' })).body.result[0].memberCount, 1, 'manager additions grant membership immediately')
    checkpoint.equal((await call({ action: 'login', username: 'colleague', password: 'colleague-password' })).status, 200)
    checkpoint.equal((await call({ action: 'login', username: 'owner', password: 'owner-password' })).status, 200)
    checkpoint.equal((await groups({ action: 'set-member-role', groupId, userId: colleague.userId, role: 'admin' })).status, 200)
    checkpoint.equal((await groups({ action: 'list' })).body.result[0].memberCount, 1)
    checkpoint.equal((await groups({ action: 'list' })).body.result[0].myRole, 'owner')
    checkpoint.equal((await groups({ action: 'members', groupId })).body.result[0].username, 'colleague')
    checkpoint.equal((await groups({ action: 'members', groupId })).body.result[0].role, 'admin')
    checkpoint.equal((await groups({ action: 'users', query: 'owner' })).body.result[0].id, account.userId)
    const stored = JSON.parse(await readFile(file, 'utf8'))
    checkpoint.equal(stored.businessUrl, business.url)
    checkpoint.ok(!JSON.stringify(registered).includes(stored.session.accessToken))
    const bypass = await call({ action: 'invoke', componentId: 'account-access-server', input: { action: 'login', username: 'owner', password: 'owner-password' } })
    checkpoint.equal(bypass.status, 400)
    checkpoint.match(bypass.body.error, /dedicated account commands/)
    const large = Buffer.from(JSON.stringify({ componentId: 'large-response', featureId: 'large-response', version: '1.0.0', hostApi: 'server-v2', entry: 'server.js', contract: 'contract.js', files: { 'server.js': "export const version='1.0.0';export default ctx=>ctx.provide('large-response',{version,health:()=>true,call:async()=> 'x'.repeat(256 * 1024 * 1024)})", 'contract.js': 'export {};' } }))
    const largeRelease = { ...release, version: '1.0.0', hostApi: JSON.parse(large.toString()).hostApi, componentId: 'large-response', sha256: sha256(large), signature: signRelease(keys.privateKey, 'large-response', '1.0.0', sha256(large)) }
    checkpoint.equal((await fetch(`${business.url}/components/apply`, { method: 'POST', headers: { authorization: 'Bearer management', 'content-type': 'application/json' }, body: JSON.stringify({ release: largeRelease, artifact: large.toString('base64') }) })).status, 200)
    const traceBytes = Buffer.from(JSON.stringify({ componentId: 'trace-probe', featureId: 'trace-probe', version: '1.0.0', hostApi: 'server-v2', entry: 'server.js', contract: 'contract.js', files: { 'server.js': "export const version='1.0.0';export default ctx=>ctx.provide('trace-probe',{version,health:()=>true,call:async()=>ctx.observe.headers()})", 'contract.js': 'export {};' } }))
    const traceRelease = { ...release, version: '1.0.0', hostApi: JSON.parse(traceBytes.toString()).hostApi, componentId: 'trace-probe', sha256: sha256(traceBytes), signature: signRelease(keys.privateKey, 'trace-probe', '1.0.0', sha256(traceBytes)) }
    checkpoint.equal((await fetch(`${business.url}/components/apply`, { method: 'POST', headers: { authorization: 'Bearer management', 'content-type': 'application/json' }, body: JSON.stringify({ release: traceRelease, artifact: traceBytes.toString('base64') }) })).status, 200)
    const remoteTrace = await call({ action: 'invoke', componentId: 'trace-probe', input: {} })
    checkpoint.equal(remoteTrace.status, 200)
    const remoteHeaders = remoteTrace.body.result
    checkpoint.match(remoteHeaders.traceparent, /^00-[a-f0-9]{32}-[a-f0-9]{16}-01$/)
    checkpoint.equal(typeof remoteHeaders['x-icode-operation-id'], 'string')
    checkpoint.deepEqual(Object.keys(remoteHeaders).sort(), ['traceparent', 'x-icode-operation-id'])
    const oversized = await call({ action: 'invoke', componentId: 'large-response', input: {} })
    checkpoint.equal(oversized.status, 400)
    checkpoint.match(oversized.body.error, /exceeds 256 MiB/)
    checkpoint.equal((await call({ action: 'invoke', componentId: 'account-access-server', input: { action: 'status' } })).body.result.userId, account.userId)
    await core.close()
    core = undefined
    core = await start()
    checkpoint.equal((await call({ action: 'invoke', componentId: 'account-access-server', input: { action: 'status' } })).body.result.userId, account.userId, 'restored origin and session are sufficient after Core restart')
    checkpoint.equal((await groups({ action: 'list' })).body.result[0].id, groupId, 'group access survives Core restart without Control')
    checkpoint.equal((await groups({ action: 'remove-member', groupId, userId: colleague.userId })).status, 200)
    checkpoint.equal((await groups({ action: 'members', groupId })).body.result.length, 0)
    checkpoint.equal((await groups({ action: 'delete', groupId })).status, 200)
    checkpoint.deepEqual((await groups({ action: 'list' })).body.result, [])
    const before = await readFile(file, 'utf8'), retained = `${file}.retained`
    await rename(file, retained)
    try {
      await mkdir(file)
      await writeFile(join(file, 'obstruction'), 'block atomic replacement')
      const failedLogout = await call({ action: 'logout' })
      checkpoint.equal(failedLogout.status, 400)
      checkpoint.match(failedLogout.body.error, /EISDIR|ENOTDIR|ENOTEMPTY|EEXIST|EPERM|EACCES/)
      checkpoint.equal(await readFile(retained, 'utf8'), before)
      checkpoint.equal((await call({ action: 'status' })).body.result.account.userId, account.userId)
    } finally {
      await rm(file, { recursive: true, force: true })
      await rename(retained, file)
    }
    checkpoint.equal(await readFile(file, 'utf8'), before)
    const revoked = await fetch(`${business.url}/business/account-access-server/call`, {
      method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${JSON.parse(before).session.accessToken}` },
      body: JSON.stringify({ input: { action: 'status' } }),
    })
    checkpoint.equal(revoked.status, 401, 'remote revocation survives a failed local logout commit')
    await core.close(); core = undefined
    core = await start()
    checkpoint.equal((await call({ action: 'logout' })).status, 200, 'revocation retry after Core restart finishes local cleanup')
    checkpoint.deepEqual(JSON.parse(await readFile(file, 'utf8')), { businessUrl: business.url, session: null })
    checkpoint.equal((await call({ action: 'login', username: 'owner', password: 'owner-password' })).status, 200)
    checkpoint.equal((await call({ action: 'refresh' })).status, 200)
    const refreshed = JSON.parse(await readFile(file, 'utf8'))
    checkpoint.notEqual(refreshed.session.accessToken, stored.session.accessToken)
    await core.close()
    core = undefined
    const unavailableIdentity = async (origin: string | undefined, pattern: RegExp) => {
      core = await start(origin)
      try {
        const state = await fetch(`http://127.0.0.1:${core.port}/api/local-state`, {headers:{authorization:'Bearer local'}}).then(response => response.json())
        const account = state.components.find((item: { id: string }) => item.id === 'account-access')
        checkpoint.equal(account.health, 'critical')
        checkpoint.match(account.lastError, pattern)
        checkpoint.ok((await call({ action: 'status' })).status >= 400)
      } finally { await core.close(); core = undefined }
    }
    await unavailableIdentity('https://different.example', /origin differs/)
    await unavailableIdentity('https://owner:secret@example.test', /business URL/)
    checkpoint.equal(JSON.parse(await readFile(file, 'utf8')).session.accessToken, refreshed.session.accessToken)
    core = await start()
    checkpoint.equal((await call({ action: 'logout' })).status, 200)
    checkpoint.deepEqual(JSON.parse(await readFile(file, 'utf8')), { businessUrl: business.url, session: null })
    checkpoint.equal((await groups({ action: 'list' })).status, 400, 'logged-out clients cannot call group business')
    await core.close(); core = undefined
    core = await start()
    checkpoint.equal((await call({ action: 'status' })).body.result.account, null)
    checkpoint.equal((await call({ action: 'login', username: 'owner', password: 'owner-password' })).status, 200, 'a logged-out Core retains its business origin across restart')
    checkpoint.equal((await call({ action: 'logout' })).status, 200)

    checkpoint.equal((await call({ action: 'invoke', componentId: 'account-access-server', input: { action: 'status' } })).status, 400)
    await core.close()
    core = undefined
    core = await start('https://new-origin.example')
    checkpoint.equal((await call({ action: 'status' })).body.result.account, null)
    await core.close(); core = undefined
    checkpoint.deepEqual(JSON.parse(await readFile(file, 'utf8')), { businessUrl: 'https://new-origin.example', session: null })
    const validLoggedOut = await readFile(file, 'utf8')
    await writeFile(file, JSON.stringify({ businessUrl: 'https://new-origin.example', session: null, username: 'owner' }))
    await unavailableIdentity(undefined, /invalid logged-out business identity/)
    checkpoint.equal(JSON.parse(await readFile(file, 'utf8')).username, 'owner', 'corrupt state remains available for diagnosis')
    await writeFile(file, validLoggedOut)
    checkpoint.deepEqual(traffic, [], 'Daemon receives no telemetry, identity or business requests')
    checkpoint.equal(remoteHeaders.traceparent.split('-')[1].length, 32, 'Core and Service preserve the same trace through the identity plugin')
    for (const secret of ['owner-password', stored.session.accessToken, stored.session.refreshToken, refreshed.session.accessToken, refreshed.session.refreshToken]) checkpoint.ok(!JSON.stringify(traffic).includes(secret), 'telemetry cannot expose business credentials')
  } finally {
    await core?.close()
    await business.close()
    await closeTestServer(daemon)
    await rm(root, { recursive: true, force: true })
  }
  })
})

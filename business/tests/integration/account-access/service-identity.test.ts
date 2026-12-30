// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { businessTest, caseTest, flowTest, type Assertions } from '../../../../engineering/testing/flow-test.js'
import { singleAccountFixture, testPgOptions } from '../../../../engineering/testing/service-pg.js'
import { checkpoint } from '../../../../engineering/testing/flow-test.js'
import { observedOperation, observedTestContext } from '../../../../engineering/testing/observed-operation-flow.js'
import { waitFor } from '../../../../engineering/testing/async.js'
import { createServer } from 'node:http'
import { generateKeyPairSync, randomBytes, randomUUID } from 'node:crypto'
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { packAccountService } from '../../../foundation/account-access/src/service/pack.js'
import { packTeamGroupsService } from '../../../foundation/team-groups/src/service/pack.js'
import declaredVersions from '../../../../engineering/release/versions.json' with { type: 'json' }
import { createTeamsServer } from '../../../../console/src/server.js'
import { createBusinessHost } from '../../../../framework/service/business-host/src/runtime/server.js'
import { sha256, signRelease } from '../../../../engineering/release/src/releases.js'
import type { ReleaseManifest } from '../../../../engineering/release/contracts/releases.js'
import type { TelemetryRecord } from '../../../../observability/telemetry/contracts/evidence.js'
import type { BusinessSession } from '../../../foundation/account-access/src/contract.js'
import { decodeTeamsOtlp, readOtlpJsonBody } from '../../../../observability/telemetry/src/otlp.js'

const rotation = (refreshToken: string) => ({ action: 'refresh' as const, refreshToken, operationId: randomUUID(), nextAccessToken: randomBytes(32).toString('base64url'), nextRefreshToken: randomBytes(32).toString('base64url') })

const keys = generateKeyPairSync('ed25519', { publicKeyEncoding: { type: 'spki', format: 'pem' }, privateKeyEncoding: { type: 'pkcs8', format: 'pem' } })
const signed = (componentId: string, version: string, bytes: Buffer, hostApi = JSON.parse(bytes.toString()).hostApi): ReleaseManifest => ({
  componentId, version, type: 'feature', artifact: 'artifact.json', sha256: sha256(bytes),
  signature: signRelease(keys.privateKey, componentId, version, sha256(bytes)), publisher: 'test', hostApi,
})
const otlpSignal = (path: string | undefined) => path?.endsWith('/traces') ? 'traces' as const : path?.endsWith('/logs') ? 'logs' as const : undefined

flowTest('signed identity plugin authorizes direct Service calls and restores sessions without Control', { category: 'business' }, async flow => {
  const root = await mkdtemp(join(tmpdir(), 'icode-business-identity-'))
  const exported: Array<{ authorization: string | undefined; records: Array<{ name: string; traceId: string; nodeId: string; operationId?: string; status: string; attributes?: Record<string, unknown> }> }> = []
  const collector = createServer(async (request, response) => {
    const signal = otlpSignal(request.url)
    if (!signal) return response.writeHead(404).end()
    exported.push({ authorization: request.headers.authorization, records: decodeTeamsOtlp(await readOtlpJsonBody(request, 1_048_576), signal, 'server') })
    response.writeHead(202, { 'content-type': 'application/json' }).end('{"accepted":true}')
  })
  await new Promise<void>(resolve => collector.listen(0, '127.0.0.1', resolve))
  const controlUrl = `http://127.0.0.1:${(collector.address() as { port: number }).port}`
  const hostIdentity = { version: '1.7.0-test.13', sha256: 'a'.repeat(64) }
  const fixture = await singleAccountFixture()
  const options = { dataDir: root, publicKey: keys.publicKey, token: 'management-secret', callToken: 'service-secret', authorizerComponentId: 'account-access-server', pg: fixture.pg, controlUrl, releaseIdentity: hostIdentity }
  const carrier = observedTestContext('service-identity-carrier')
  let app!: Awaited<ReturnType<typeof createBusinessHost>>
  const request = (path: string, input: unknown, credential?: string) => fetch(`${app.url}${path}`, {
    method: 'POST', headers: { 'content-type': 'application/json', ...carrier.context.observe.headers(), ...(credential ? { authorization: `Bearer ${credential}` } : {}), 'x-icode-user-id': 'admin', 'x-icode-role': 'admin' }, body: JSON.stringify(input),
  })
  const call = (input: unknown, credential?: string, component = 'account-access-server') => request(`/business/${component}/call`, { input }, credential)
  let assertions: Assertions | undefined
  const install = async (componentId: string, version: string, bytes: Buffer, hostApi = JSON.parse(bytes.toString()).hostApi) => {
    const artifact = JSON.parse(bytes.toString())
    const response = await request('/components/apply', { release: { ...signed(componentId, version, bytes, hostApi), ...(artifact.dependencies ? { dependencies: artifact.dependencies } : {}) }, artifact: bytes.toString('base64') }, options.token)
    const activeAssertions: Assertions = assertions!
    activeAssertions.equal(response.status, 200, await response.text())
  }
  const file = join(root, 'identity.json')
  const admin = fixture.admin
  const sql = async (query: string, params: unknown[] = []) => (await admin.query(query, params as never[])).rows
  const committed = async () => (await sql('SELECT id, operation_id, action, actor_id, node_id, version, committed_at FROM account_access.account_commits ORDER BY revision')).map((row: any) => ({
    id: row.id, operationId: row.operation_id, action: row.action, actorId: row.actor_id,
    ...(row.node_id === null ? {} : { nodeId: row.node_id }), version: row.version, committedAt: row.committed_at.toISOString(),
  }))
  const storedUsers = () => sql('SELECT id, username, password_salt, password_hash, external_id, created_at FROM account_access.users ORDER BY created_at, id')
  const storedSessions = () => sql('SELECT access_hash, refresh_hash, user_id, access_expires_at, refresh_expires_at FROM account_access.sessions')
  const rawStore = async () => JSON.stringify({ users: await storedUsers(), sessions: await storedSessions(), commits: await committed(),
    claims: await sql('SELECT user_id, node_id, claim_hash, expires_at FROM account_access.device_claims') })
  try {
    const initialBusinessRecords = () => {
      const records = exported.flatMap(batch => batch.records) as TelemetryRecord[]
      const selected = records.find(record => record.kind === 'span' && record.name === 'business.request' && record.componentId === 'account-access-server')
      if (!selected) return records
      return records.filter(record => record.spanId === selected.spanId || record.spanId === selected.parentSpanId
        || record.parentSpanId === selected.spanId || record.parentSpanId === selected.parentSpanId)
    }
    await observedOperation(flow, initialBusinessRecords, { name: 'business.request', componentId: 'account-access-server', terminal: 'error', parentOperations: [{ name: 'service.http.request', componentId: 'teams-business-host' }] }, async (checkpoint: Assertions) => {
    assertions = checkpoint
    app = await createBusinessHost(options)
      checkpoint.equal((await fetch(`${app.url}/identity`)).status, 401)
    const identityResponse = await fetch(`${app.url}/identity`, { headers: { authorization: `Bearer ${options.token}` } })
    checkpoint.equal(identityResponse.status, 200)
    checkpoint.deepEqual(await identityResponse.json(), { componentId: 'business-host', ...hostIdentity })
    checkpoint.equal((await call({ action: 'login' })).status, 500, 'missing authorizer cannot bypass authorization')
    const accountServerVersion = declaredVersions.components['account-access-server']
    const [accountMajor, accountMinor, accountPatch] = accountServerVersion.split('.').map(Number)
    const replacementAccountServerVersion = `${accountMajor}.${accountMinor}.${(accountPatch ?? 0) + 1}`
    const artifact = join(root, 'identity.json')
    await packAccountService(accountServerVersion, artifact)
    await install('account-access-server', accountServerVersion, await readFile(artifact))
    const echo = (hostApi: string) => Buffer.from(JSON.stringify({ componentId: 'business-example', featureId: 'business-example', version: '1.0.0', hostApi, entry: 'server.js', contract: 'contract.js', files: {
      'server.js': `export const version='1.0.0';export default ctx=>ctx.provide('business-example',{version,health:()=>true,call:async(input,principal)=>({subject:principal?.subject,value:input.value})})`, 'contract.js': 'export {};',
    } }))
    await install('business-example', '1.0.0', echo('server-v2'))
    checkpoint.equal((await call({ value: 'forged', principal: { subject: 'admin' } }, undefined, 'business-example')).status, 401)
    const registered = await call({ action: 'register', username: 'owner', password: 'owner-password' })
    checkpoint.equal(registered.status, 200)
    let session = await registered.json() as BusinessSession
    checkpoint.equal(typeof session.accessExpiresAt, 'number', 'issued sessions carry the access expiry for client-side renewal')
    checkpoint.ok(session.accessExpiresAt! > Date.now() && session.accessExpiresAt! <= Date.now() + 15 * 60_000)
    const firstCommit = (await committed())[0]
    checkpoint.equal(firstCommit.action, 'register')
    checkpoint.equal(firstCommit.actorId, session.userId)
    checkpoint.ok(firstCommit.id && firstCommit.operationId && firstCommit.committedAt)
    checkpoint.deepEqual(Object.keys(firstCommit).sort(), ['action', 'actorId', 'committedAt', 'id', 'operationId', 'version'])
    for (const secret of ['owner-password', session.accessToken, session.refreshToken]) checkpoint.ok(!(await rawStore()).includes(secret))
    for (const credential of [options.token, options.callToken, 'invalid']) checkpoint.equal((await call({ action: 'status' }, credential)).status, 401)
    checkpoint.equal((await request('/components/business-example/disable', {}, session.accessToken)).status, 401)
    const result = await call({ value: 'ok', principal: { subject: 'admin' } }, session.accessToken, 'business-example')
    checkpoint.deepEqual(await result.json(), { subject: session.userId, value: 'ok' })
    const legacy = Buffer.from(echo('server-v1').toString().replaceAll('business-example', 'legacy-example'))
    await install('legacy-example', '1.0.0', legacy, 'server-v1')
    checkpoint.equal((await call({ value: 'old API' }, session.accessToken, 'legacy-example')).status, 500, 'old plugin contracts are never assumed to accept user identity')
    checkpoint.equal((await call({ action: 'login', username: 'owner', password: 'wrong-password' })).status, 401)
    checkpoint.equal((await call({ action: 'register', username: 'OWNER', password: 'owner-password' })).status, 409)
    await sql(`REVOKE INSERT ON account_access.users FROM "${fixture.name}"`)
    const deniedStore = { users: await storedUsers(), commits: await committed() }
    checkpoint.equal((await call({ action: 'register', username: 'second', password: 'second-password' })).status, 500)
    checkpoint.deepEqual(await storedUsers(), deniedStore.users, 'a failed transaction leaves no partial write behind')
    checkpoint.deepEqual(await committed(), deniedStore.commits)
    await sql(`GRANT INSERT ON account_access.users TO "${fixture.name}"`)
    checkpoint.equal((await call({ action: 'register', username: 'second', password: 'second-password' })).status, 200)
    const loggedIn = await call({ action: 'login', username: 'OWNER', password: 'owner-password' })
    checkpoint.equal(loggedIn.status, 200)
    checkpoint.equal((await loggedIn.json()).userId, session.userId)
    const proof = await call({ action: 'identity-proof' }, session.accessToken)
    checkpoint.equal(proof.status, 200)
    checkpoint.deepEqual(await proof.json(), { userId: session.userId, username: 'owner', externalId: null },
      'federation proof exposes the caller identity only, externalId null for local accounts')
    checkpoint.equal((await call({ action: 'identity-proof' })).status, 401, 'identity-proof requires an authenticated caller')
    checkpoint.equal((await call({ action: 'identity-proof' }, 'invalid')).status, 401)
    const separate = await (await call({ action: 'login', username: 'owner', password: 'owner-password' })).json() as BusinessSession
    checkpoint.equal((await call({ action: 'logout', refreshToken: 'invalid', userId: session.userId })).status, 400)
    const traceId = '1234567890abcdef1234567890abcdef'
    const prior = await fetch(`${app.url}/components/business-example/call`, { method: 'POST', headers: { authorization: 'Bearer service-secret', 'content-type': 'application/json', traceparent: `00-${traceId}-1234567890abcdef-01`, 'x-icode-node-id': 'previous-device' }, body: JSON.stringify({ input: { value: 'trusted-call-same-trace' } }) })
    checkpoint.equal(prior.status, 200)
    const direct = (operationId: string) => fetch(`${app.url}/business/account-access-server/call`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer invalid', traceparent: `00-${traceId}-1234567890abcdef-01`, 'x-icode-operation-id': operationId, 'x-icode-node-id': 'forged-device' }, body: JSON.stringify({ input: { action: 'status' } }) })
    checkpoint.equal((await direct('invalid operation')).status, 400)
    checkpoint.equal((await direct('direct-denied')).status, 401)
    const beforeLogout = { sessions: await storedSessions(), commits: await committed() }
    await sql(`REVOKE DELETE ON account_access.sessions FROM "${fixture.name}"`)
    checkpoint.equal((await call({ action: 'logout', refreshToken: separate.refreshToken })).status, 500)
    checkpoint.deepEqual(await storedSessions(), beforeLogout.sessions)
    checkpoint.deepEqual(await committed(), beforeLogout.commits)
    checkpoint.equal((await call({ action: 'status' }, separate.accessToken)).status, 200, 'failed revocation cannot publish uncommitted state')
    await sql(`GRANT DELETE ON account_access.sessions TO "${fixture.name}"`)
    checkpoint.equal((await call({ action: 'logout', refreshToken: separate.refreshToken })).status, 200)
    checkpoint.equal((await call({ action: 'status' }, separate.accessToken)).status, 401)
    checkpoint.equal((await call(rotation(separate.refreshToken))).status, 401)
    checkpoint.equal((await call({ action: 'status' }, session.accessToken)).status, 200, 'revocation is scoped to one session, not the whole user')
    const afterLogout = await committed()
    checkpoint.equal(afterLogout.filter((commit: any) => commit.action === 'logout').length, 1)
    checkpoint.equal(afterLogout.at(-1)!.actorId, separate.userId)
    await app.close()
    checkpoint.ok(exported.flatMap(batch => batch.records).some(record => record.operationId === firstCommit.operationId && record.attributes?.['result.commitId'] === firstCommit.id), 'actual Worker observation links the committed receipt')
    const directRecords = exported.flatMap(batch => batch.records).filter(record => record.traceId === traceId)
    checkpoint.ok(directRecords.some(record => record.operationId === 'direct-denied' && record.status === 'error'))
    checkpoint.ok(directRecords.every(record => record.nodeId === 'server'), 'untrusted node headers cannot attribute direct requests to a device')
    checkpoint.ok(exported.every(batch => batch.authorization === 'Bearer management-secret'))
    checkpoint.ok(!JSON.stringify(exported.flatMap(batch => batch.records)).includes(session.refreshToken))
    app = await createBusinessHost(options)
    const commitsBeforeRetry = await committed()
    checkpoint.equal((await call({ action: 'logout', refreshToken: separate.refreshToken })).status, 200, 'already revoked sessions need no second write after restart')
    checkpoint.deepEqual(await committed(), commitsBeforeRetry, 'repeated logout cannot add a revocation receipt')
    checkpoint.equal((await call({ action: 'status' }, separate.accessToken)).status, 401)
    const attempts = [rotation(session.refreshToken), rotation(session.refreshToken)]
    const refreshed = await Promise.all(attempts.map(command => call(command)))
    checkpoint.deepEqual(refreshed.map(response => response.status).sort(), [200, 401])
    checkpoint.equal((await call({ action: 'status' }, session.accessToken)).status, 401)
    const winner = refreshed.findIndex(response => response.status === 200)
    session = { ...await refreshed[winner].json(), accessToken: attempts[winner].nextAccessToken, refreshToken: attempts[winner].nextRefreshToken } as BusinessSession
    checkpoint.ok(typeof session.accessExpiresAt === 'number' && session.accessExpiresAt! > Date.now(), 'rotated sessions restate the access expiry')
    const history = await committed()
    checkpoint.equal(history.filter((commit: any) => commit.action === 'refresh').length, 1, 'racing refresh commits once')
    checkpoint.deepEqual(history[0], firstCommit)
    const claimNode = randomUUID()
    const claim = await (await call({ action: 'issue-device-claim', nodeId: claimNode }, session.accessToken)).json()
    const claimHistory = await committed()
    checkpoint.equal(claimHistory.at(-1)!.nodeId, claimNode)
    checkpoint.equal(claimHistory.at(-1)!.action, 'issue-device-claim')
    checkpoint.ok(!JSON.stringify(claimHistory).includes(claim.claimToken))
    const projectionResponse = await fetch(`${app.url}/components/account-access-server/snapshot`, { headers: { authorization: `Bearer ${options.token}` } })
    const projection = await projectionResponse.json()
    checkpoint.deepEqual(projection.commits.records, claimHistory)
    for (const secret of [session.accessToken, session.refreshToken, claim.claimToken, 'owner-password', 'passwordHash', 'accessHash', 'refreshHash']) checkpoint.ok(!JSON.stringify(projection.commits).includes(secret))
    const groupsArtifact = join(root, 'team-groups.json')
    await packTeamGroupsService('2.0.4', groupsArtifact)
    await install('team-groups-server', '2.0.4', await readFile(groupsArtifact))
    const control = await createTeamsServer({ environmentPlugins: { defaults: [], disabled: [], config: {} }, dataFile: join(root, 'isolated-control.json'), businessUrl: app.url, businessToken: options.token, agentToken: 'test-agent-token' })
    try {
      const admin = await (await fetch(`${control.url}/api/admin/bootstrap`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ username: 'reviewer', password: 'review-password' }) })).json()
      const deviceCredential = 'd'.repeat(43)
      const registerDevice = (token = claim.claimToken, credential = deviceCredential) => fetch(`${control.url}/api/nodes/register-account`, { method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ nodeId: claimNode, hostname: 'login-device', platform: 'linux', credential, claimToken: token }) })
      checkpoint.equal((await registerDevice('x'.repeat(43))).status, 401)
      checkpoint.equal((await registerDevice()).status, 201)
      checkpoint.equal((await registerDevice()).status, 200, 'retry after an uncertain response is idempotent')
      const registeredNodes = await (await fetch(`${control.url}/api/nodes`, { headers: { authorization: `Bearer ${admin.accessToken}` } })).json()
      checkpoint.deepEqual(registeredNodes.map((node: any) => ({ id: node.id, userId: node.accountUserId, username: node.accountUsername })), [{ id: claimNode, userId: session.userId, username: 'owner' }])
      const revokeDevice = () => fetch(`${control.url}/api/nodes/${claimNode}/revoke`, { method: 'POST', headers: { authorization: `Bearer ${admin.accessToken}`, 'content-type': 'application/json' }, body: '{}' })
      const heartbeat = (credential: string) => fetch(`${control.url}/api/node/heartbeat`, { method: 'POST', headers: { authorization: `Bearer ${credential}`, 'content-type': 'application/json' }, body: JSON.stringify({ nodeId: claimNode, hostname: 'login-device', platform: 'linux', components: [] }) })
      checkpoint.equal((await revokeDevice()).status, 200)
      checkpoint.equal((await heartbeat(deviceCredential)).status, 401, 'revoked credentials cannot use ordinary device APIs')
      checkpoint.equal((await registerDevice('x'.repeat(43))).status, 401, 'revoked registration still requires a valid account claim')
      const replacementCredential = 'e'.repeat(43)
      checkpoint.equal((await registerDevice(claim.claimToken, replacementCredential)).status, 200, 'valid account registration refreshes a revoked device and credential')
      checkpoint.equal((await heartbeat(deviceCredential)).status, 401, 'replaced credential is invalidated in the live index')
      checkpoint.equal((await heartbeat(replacementCredential)).status, 200, 'refreshed credential immediately resumes ordinary device APIs')
      checkpoint.equal((await revokeDevice()).status, 200)
      const bindDevice = (token: string, credential = replacementCredential) => fetch(`${control.url}/api/node/bind-account`, { method: 'POST', headers: { authorization: `Bearer ${credential}`, 'content-type': 'application/json' }, body: JSON.stringify({ claimToken: token }) })
      checkpoint.equal((await bindDevice('x'.repeat(43))).status, 401)
      checkpoint.equal((await bindDevice(claim.claimToken, deviceCredential)).status, 401)
      checkpoint.equal((await bindDevice(claim.claimToken)).status, 200, 'installed revoked device can bind with its credential and account proof')
      checkpoint.equal((await heartbeat(replacementCredential)).status, 200, 'installed rebinding restores normal connectivity')
      const otherSession = await (await call({ action: 'register', username: 'new-owner', password: 'new-owner-password' })).json() as BusinessSession
      const otherClaim = await (await call({ action: 'issue-device-claim', nodeId: claimNode }, otherSession.accessToken)).json()
      checkpoint.equal((await bindDevice(otherClaim.claimToken)).status, 200, 'verified user can refresh the device account relationship')
      const reboundNodes = await (await fetch(`${control.url}/api/nodes`, { headers: { authorization: `Bearer ${admin.accessToken}` } })).json()
      checkpoint.equal(reboundNodes.length, 1)
      checkpoint.equal(reboundNodes[0].accountUserId, otherSession.userId)
      checkpoint.equal(reboundNodes[0].lifecycle, 'active')
      checkpoint.equal((await registerDevice()).status, 200, 'registration also refreshes an existing account relationship')
      const beforeRejectedDeletion = await rawStore()
      for (const credential of [deviceCredential, replacementCredential]) {
        const response = await fetch(`${control.url}/api/node/delete-account`, { method: 'POST', headers: { authorization: `Bearer ${credential}`, 'content-type': 'application/json' }, body: JSON.stringify({ accessToken: session.accessToken, requestId: randomUUID() }) })
        checkpoint.equal(response.status, 404, 'removed Control route cannot initiate account deletion')
      }
      checkpoint.equal(await rawStore(), beforeRejectedDeletion)
      const endpoint = `${control.url}/api/agent/operations?source=committed&componentId=account-access-server`
      checkpoint.equal((await fetch(endpoint)).status, 401)
      const response = await fetch(endpoint, { headers: { authorization: `Bearer ${admin.accessToken}` } })
      checkpoint.equal(response.status, 200)
      const view = await response.json()
      checkpoint.deepEqual(view.commits.records, await committed())
      checkpoint.equal(view.evidence.missing, true, 'account results are available without Trace delivery')
    } finally { await control.close() }
    await app.close()
    app = await createBusinessHost(options)
    checkpoint.deepEqual(await (await call({ action: 'status' }, session.accessToken)).json(), { userId: session.userId, username: 'owner' })
    checkpoint.deepEqual(await (await call({ value: 'after-restart' }, session.accessToken, 'business-example')).json(), { subject: session.userId, value: 'after-restart' })
    await packAccountService(replacementAccountServerVersion, artifact)
    await install('account-access-server', replacementAccountServerVersion, await readFile(artifact))
    checkpoint.equal((await call({ action: 'status' }, session.accessToken)).status, 200, 'plugin program replacement preserves sessions')
    const malformed = Buffer.from((await readFile(artifact)).toString().replace('"server-v3"', '"server-v99"'))
    checkpoint.equal((await request('/components/apply', { release: signed('account-access-server', replacementAccountServerVersion, malformed), artifact: malformed.toString('base64') }, options.token)).status, 500)
    checkpoint.equal((await call({ action: 'status' }, session.accessToken)).status, 200, 'incompatible candidate cannot displace the authorizer')
    checkpoint.equal((await request('/components/account-access-server/disable', {}, options.token)).status, 200)
    checkpoint.equal((await call({ value: 'unavailable' }, session.accessToken, 'business-example')).status, 500, 'unavailable authority cannot fall back to service credentials')
    await install('account-access-server', replacementAccountServerVersion, await readFile(artifact))
    const retained = await (await call({ action: 'register', username: 'retained-account', password: 'retained-password' })).json() as BusinessSession
    const peer = await (await call({ action: 'login', username: 'retained-account', password: 'retained-password' })).json() as BusinessSession
    const unchanged = await rawStore()
    checkpoint.equal((await call({ action: 'delete-account' }, retained.accessToken)).status, 400, 'removed business command is unsupported')
    checkpoint.equal((await request('/components/account-access-server/delete-account', { accessToken: retained.accessToken, requestId: randomUUID(), expectedUserId: retained.userId }, options.token)).status, 404, 'removed management route is unavailable')
    checkpoint.equal((await call({ action: 'delete-account' }, options.token)).status, 401, 'management credential cannot invoke a business account command')
    checkpoint.equal(await rawStore(), unchanged, 'rejected deletion leaves users, sessions, claims and commits untouched')
    checkpoint.equal((await call({ action: 'status' }, retained.accessToken)).status, 200)
    checkpoint.equal((await call({ action: 'status' }, peer.accessToken)).status, 200)
    checkpoint.equal((await call({ action: 'logout', refreshToken: retained.refreshToken })).status, 200)
    checkpoint.equal((await call({ action: 'status' }, retained.accessToken)).status, 401)
    checkpoint.equal((await call(rotation(retained.refreshToken))).status, 401)
    checkpoint.equal((await call({ action: 'status' }, peer.accessToken)).status, 200, 'logout retains other sessions')
    checkpoint.equal((await call({ action: 'login', username: 'retained-account', password: 'retained-password' })).status, 200, 'logout retains the account')
    checkpoint.ok((await storedUsers()).some((user: any) => user.id === retained.userId))
    await app.close()
    await sql('UPDATE account_access.account_commits SET revision = -revision')
    await checkpoint.rejects(createBusinessHost(options), /invalid account commit history/)
    checkpoint.equal(Number((await sql('SELECT revision FROM account_access.account_commits WHERE id = $1', [firstCommit.id]))[0].revision), -1, 'failed restore cannot discard damaged business facts')
    await sql('UPDATE account_access.account_commits SET revision = -revision')
    const orphan = (await storedUsers()).find((user: any) => user.id === session.userId)!
    const validateUsers = await fixture.orphanReferences('account_access.users', session.userId)
    await checkpoint.rejects(createBusinessHost(options), /invalid account store/)
    checkpoint.equal((await storedSessions()).some((item: any) => item.user_id === session.userId), true, 'failed restore cannot discard damaged business facts')
    await sql('INSERT INTO account_access.users (id, username, password_salt, password_hash, external_id, created_at) VALUES ($1, $2, $3, $4, $5, $6)',
      [orphan.id, orphan.username, orphan.password_salt, orphan.password_hash, orphan.external_id, orphan.created_at])
    await validateUsers()
    app = await createBusinessHost(options)
    checkpoint.equal((await call({ action: 'status' }, session.accessToken)).status, 200)
    await app.close()
    await sql("UPDATE account_access.sessions SET access_expires_at = now() - interval '2 seconds'")
    app = await createBusinessHost(options)
    checkpoint.equal((await call({ action: 'status' }, session.accessToken)).status, 401)
    checkpoint.equal((await call(rotation(session.refreshToken))).status, 200)
    })
  } finally {
    await app.close()
    await fixture.close()
    await carrier.context.fiber.dispose()
    await new Promise<void>((resolve, reject) => collector.close(error => error ? reject(error) : resolve()))
    await rm(root, { recursive: true, force: true })
  }
})


flowTest('missing group snapshots remain distinct from live Service and available account business', { category: 'business' }, async flow => {
  const { RemoteBusinessHost, ServiceSnapshotUnavailableError } = await import('../../../../operations/tests/support/applications/deployment/remote-business-host.js')
  const { HttpResponseError } = await import('../../../../framework/shared/http/http.js')
  const root = await mkdtemp(join(tmpdir(), 'icode-snapshot-readiness-'))
  const serviceRecords: TelemetryRecord[] = []
  const collector = createServer(async (request, response) => {
    const signal = otlpSignal(request.url)
    if (!signal) return response.writeHead(404).end()
    serviceRecords.push(...decodeTeamsOtlp(await readOtlpJsonBody(request, 1_048_576), signal, 'server'))
    response.writeHead(202, { 'content-type': 'application/json' }).end('{"accepted":true}')
  })
  await new Promise<void>((resolve, reject) => collector.listen(0, '127.0.0.1', resolve).once('error', reject))
  const fixture = await singleAccountFixture()
  const service = await createBusinessHost({ dataDir: join(root, 'service'), token: 'management', callToken: 'business', pg: fixture.pg, controlUrl: `http://127.0.0.1:${(collector.address() as { port: number }).port}` })
  const client = new RemoteBusinessHost(service.url, 'management')
  const control = await createTeamsServer({ environmentPlugins: { defaults: [], disabled: [], config: {} }, dataFile: join(root, 'control.json'), businessUrl: service.url, businessToken: 'management', agentToken: 'reader' })
  try {
    const artifact = join(root, 'account.json')
    await packAccountService('3.1.4', artifact)
    const bytes = await readFile(artifact)
    await client.apply({ componentId: 'account-access-server', version: '3.1.4', artifact: 'account.json', sha256: sha256(bytes), publisher: 'test', hostApi: 'server-v3' }, bytes)
    const records = () => [...client.records, ...serviceRecords]
    await observedOperation(flow, records, { name: 'service.http.request', componentId: 'teams-business-host', terminal: 'error', parentOperations: [{ name: 'service.remote.request', componentId: 'teams-server' }], event: 'http.request.result', attributes: { 'http.response.status_code': 503 } }, async (assert: Assertions) => {
      const before = serviceRecords.length
      await assert.rejects(() => client.managementSnapshot('team-groups-server'), error => error instanceof ServiceSnapshotUnavailableError && error.reason === 'not-loaded' && error.componentId === 'team-groups-server')
      await waitFor(() => serviceRecords.length, value => value > before, 'snapshot Service trace')
      const read = async (componentId: string, token = 'reader') => {
        const response = await fetch(`${control.url}/api/agent/operations?source=committed&componentId=${componentId}`, { headers: { authorization: `Bearer ${token}` } })
        return { status: response.status, body: await response.json() }
      }
      assert.equal((await read('team-groups-server', 'wrong')).status, 401)
      const unavailable = await read('team-groups-server')
      assert.equal(unavailable.status, 503)
      assert.match(unavailable.body.error, /team-groups-server.*not-loaded/)
      assert.equal((await read('account-access-server')).status, 200, 'missing groups cannot mark unrelated account queries unavailable')
      assert.equal((await (await fetch(`${service.url}/health`)).json()).ok, true)
      assert.equal((await (await fetch(`${control.url}/health`)).json()).ok, true)
      const raw = new HttpResponseError(503, { secret: 'private-response' }, 'unavailable')
      assert.doesNotMatch(JSON.stringify(raw), /private-response/, 'structured response bodies are not enumerable log fields')
    })
  } finally {
    await control.close(); await client.close(); await client.flushObservation(); await service.close(); await fixture.close()
    await new Promise<void>((resolve, reject) => collector.close(error => error ? reject(error) : resolve()))
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('snapshot diagnostics accept only matching structured Service unavailability', { category: 'unit', reason: 'Isolated calculation, validation or static contract; no runtime business flow is exercised.' }, async () => {
  const { RemoteBusinessHost, ServiceSnapshotUnavailableError } = await import('../../../../operations/tests/support/applications/deployment/remote-business-host.js')
  let status = 503
  let body: Record<string, unknown> = { code: 'snapshot-unavailable', componentId: 'team-groups-server', reason: 'changing', error: 'remote detail' }
  const server = createServer((_request, response) => { response.writeHead(status, { 'content-type': 'application/json' }); response.end(JSON.stringify(body)) })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const address = server.address() as { port: number }
  const client = new RemoteBusinessHost(`http://127.0.0.1:${address.port}`, 'management')
  try {
    await checkpoint.rejects(() => client.managementSnapshot('team-groups-server'), error => error instanceof ServiceSnapshotUnavailableError && error.reason === 'changing')
    for (const changed of [{ code: 'different' }, { componentId: 'another-server' }, { reason: '<script>private</script>' }]) {
      const original = body
      body = { ...original, ...changed }
      await checkpoint.rejects(() => client.managementSnapshot('team-groups-server'), error => error instanceof Error && !(error instanceof ServiceSnapshotUnavailableError))
      body = original
    }
    status = 500
    await checkpoint.rejects(() => client.managementSnapshot('team-groups-server'), error => error instanceof Error && !(error instanceof ServiceSnapshotUnavailableError))
  } finally { await client.close(); await new Promise<void>(resolve => server.close(() => resolve())) }
})

caseTest('Service telemetry delivery failures and cancellation-resistant sinks never delay business responses', { category: 'trace-contract', reason: 'Exercises telemetry transport failure isolation from Service business responses.' }, async () => {
  for (const mode of ['rejected', 'ignores-cancellation'] as const) {
    const root = await mkdtemp(join(tmpdir(), `icode-service-telemetry-${mode}-`))
    const collector = createServer(async (request, response) => {
      for await (const _chunk of request) { }
      if (mode === 'rejected') return response.writeHead(503).end('unavailable')
      await new Promise(() => {})
    })
    await new Promise<void>((resolve, reject) => collector.listen(0, '127.0.0.1', resolve).once('error', reject))
    const controlUrl = `http://127.0.0.1:${(collector.address() as { port: number }).port}`
    let app: Awaited<ReturnType<typeof createBusinessHost>> | undefined
    try {
      app = await createBusinessHost({ dataDir: root, token: 'management', callToken: 'business', pg: testPgOptions(), controlUrl })
      const artifact = Buffer.from(JSON.stringify({ componentId: 'business-example', featureId: 'business-example', version: '1.0.0', hostApi: 'server-v2', entry: 'server.js', contract: 'contract.js', files: {
        'server.js': "export const version='1.0.0';export default ctx=>ctx.provide('business-example',{version,health:()=>true,call:async input=>({value:input.value})})",
        'contract.js': 'export {};',
      } }))
      const applied = await fetch(`${app.url}/components/apply`, { method: 'POST', headers: { authorization: 'Bearer management', 'content-type': 'application/json' }, body: JSON.stringify({
        release: signed('business-example', '1.0.0', artifact), artifact: artifact.toString('base64'),
      }) })
      checkpoint.equal(applied.status, 200, await applied.text())
      const response = await Promise.race([
        fetch(`${app.url}/components/business-example/call`, { method: 'POST', headers: { authorization: 'Bearer business', 'content-type': 'application/json' }, body: JSON.stringify({ input: { value: mode } }) }),
        new Promise<never>((_resolve, reject) => setTimeout(() => reject(new Error(`${mode} telemetry sink delayed the business response`)), 500)),
      ])
      checkpoint.equal(response.status, 200)
      checkpoint.deepEqual(await response.json(), { value: mode })
    } finally {
      await app?.close()
      collector.closeAllConnections()
      await new Promise<void>(resolve => collector.close(() => resolve()))
      await rm(root, { recursive: true, force: true })
    }
  }
})

flowTest('Service startup and HTTP capabilities keep management credentials separate from business callers', { category: 'business' }, async flow => {
  const root = await mkdtemp(join(tmpdir(), 'icode-service-credential-boundary-'))
  const records: TelemetryRecord[] = []
  const carrier = observedTestContext('service-credential-carrier')
  const collector = createServer(async (request, response) => {
    const signal = otlpSignal(request.url)
    if (!signal) return response.writeHead(404).end()
    records.push(...decodeTeamsOtlp(await readOtlpJsonBody(request, 1_048_576), signal, 'server'))
    response.writeHead(202, { 'content-type': 'application/json' }).end('{"accepted":true}')
  })
  await new Promise<void>((resolve, reject) => collector.listen(0, '127.0.0.1', resolve).once('error', reject))
  const controlUrl = `http://127.0.0.1:${(collector.address() as { port: number }).port}`
  const dataDir = join(root, 'service')
  try {
    for (const tokens of [{ token: '', callToken: 'business' }, { token: 'management', callToken: '' }, { token: 'same', callToken: 'same' }]) {
      const before = records.length
      await observedOperation(flow, () => records, { name: 'service.host.start', componentId: 'teams-business-host', terminal: 'error' }, async (assert: Assertions) => {
        await assert.rejects(createBusinessHost({ dataDir, ...tokens, pg: testPgOptions(), controlUrl }), /distinct management and business call tokens are required/)
        await waitFor(() => records.length, value => value > before, 'failed Service startup trace')
      })
    }
    let app!: Awaited<ReturnType<typeof createBusinessHost>>
    await observedOperation(flow, () => records, { name: 'service.host.start', componentId: 'teams-business-host', terminal: 'ok', event: 'service.host.listening' }, async (assert: Assertions) => {
      await assert.rejects(stat(dataDir), { code: 'ENOENT' })
      await assert.rejects(createTeamsServer({ environmentPlugins: { defaults: [], disabled: [], config: {} }, dataFile: join(root, 'control.json'), businessUrl: 'http://127.0.0.1:1' }), /management token is required/)
      await assert.rejects(readFile(join(root, 'control.json')), { code: 'ENOENT' })
      const before = records.length
      app = await createBusinessHost({ dataDir, token: 'management-canary', callToken: 'business-canary', pg: testPgOptions(), controlUrl })
      await waitFor(() => records.length, value => value > before, 'successful Service startup trace')
    })
    try {
      const request = async (path: string, method: string, expected: number, token?: string) => {
        const before = records.length
        return observedOperation(flow, () => records, { name: 'service.http.request', componentId: 'teams-business-host', terminal: expected >= 400 ? 'error' : 'ok', event: 'http.request.result', attributes: { 'http.response.status_code': expected } }, async (assert: Assertions) => {
          const response = await fetch(`${app.url}${path}`, { method, headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), 'content-type': 'application/json', ...carrier.context.observe.headers() }, ...(method === 'POST' ? { body: '{invalid-json' } : {}) })
          const body = await response.text()
          assert.doesNotMatch(body, /management-canary|business-canary/)
          assert.equal(response.status, expected)
          await waitFor(() => records.length, value => value > before, 'Service HTTP trace')
          return response.status
        })
      }
      for (const [method, path] of [['GET', '/components'], ['GET', '/diagnostics/logging'], ['GET', '/components/operations/missing'], ['GET', '/components/example/snapshot'], ['POST', '/components/operations'], ['POST', '/components/apply'], ['POST', '/components/example/disable'], ['POST', '/components/example/rollback']]) {
        for (const token of [undefined, 'wrong', 'business-canary']) await request(path, method, 401, token)
      }
      for (const token of [undefined, 'wrong', 'management-canary']) await request('/components/example/call', 'POST', 401, token)
      await request('/components', 'GET', 200, 'management-canary')
      await request('/health', 'GET', 200)
      await observedOperation(flow, () => records, { name: 'service.http.request', componentId: 'teams-business-host', terminal: 'ok', event: 'http.request.result', attributes: { 'http.response.status_code': 200 } }, async (assert: Assertions) => {
        const response = await fetch(`${app.url}/components`, { headers: { authorization: 'Bearer management-canary', ...carrier.context.observe.headers() } })
        assert.deepEqual(await response.json(), [], 'unauthorized mutations never install or disable a component')
      })
    } finally { await app.close() }
  } finally {
    await carrier.context.fiber.dispose()
    await new Promise<void>((resolve, reject) => collector.close(error => error ? reject(error) : resolve()))
    await rm(root, { recursive: true, force: true })
  }
})

// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { caseTest, checkpoint, flowTest, type Assertions } from '../../../../engineering/testing/flow-test.js'
import { bindObservedOperation } from '../../../../engineering/testing/observed-operation-flow.js'
import { telemetryReceiver } from '../../../../engineering/testing/telemetry-receiver.js'
import { traceHeaders } from '../../../../observability/telemetry/src/telemetry.js'
import { testPgOptions, resetPluginStores } from '../../../../engineering/testing/service-pg.js'
import { generateKeyPairSync } from 'node:crypto'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { createBusinessHost } from '../../../../framework/service/business-host/src/runtime/server.js'
import { packAccountService } from '../../../foundation/account-access/src/service/pack.js'
import { packTeamGroupsService } from '../../../foundation/team-groups/src/service/pack.js'
import { sha256, signRelease } from '../../../../engineering/release/src/releases.js'

const keys = generateKeyPairSync('ed25519', { publicKeyEncoding: { type: 'spki', format: 'pem' }, privateKeyEncoding: { type: 'pkcs8', format: 'pem' } })

caseTest('my-groups returns the groups the verified identity belongs to without owner privileges', { category: 'unit', reason: 'Roster self-service (spec feishu-group-task-extraction §3/§7): claiming needs a membership check any team member can run, not just group owners.' }, async t => {
  const root = await mkdtemp(join(tmpdir(), 'icode-groups-my-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  await resetPluginStores()
  const app = await createBusinessHost({ dataDir: root, token: 'management', callToken: 'service', publicKey: keys.publicKey, authorizerComponentId: 'account-access-server', pg: testPgOptions() })
  try {
    const install = async (componentId: string, pack: (version: string, file: string) => Promise<unknown>) => {
      const artifact = join(root, `${componentId}.json`)
      const version = componentId === 'account-access-server' ? '3.1.4' : componentId === 'team-groups-server' ? '2.0.4' : '1.0.0'; await pack(version, artifact)
      const bytes = await readFile(artifact)
      const release = { componentId, version, dependencies: JSON.parse(bytes.toString('utf8')).dependencies, type: 'feature', artifact: 'artifact.json', publisher: 'test', hostApi: JSON.parse(bytes.toString()).hostApi, sha256: sha256(bytes), signature: signRelease(keys.privateKey, componentId, version, sha256(bytes)) }
      const response = await fetch(`${app.url}/components/apply`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer management' }, body: JSON.stringify({ release, artifact: bytes.toString('base64') }) })
      if (response.status !== 200) throw new Error(`installing ${componentId} failed: ${await response.text()}`)
    }
    await install('account-access-server', packAccountService)
    await install('team-groups-server', packTeamGroupsService)
    const register = async (username: string) => {
      const response = await fetch(`${app.url}/business/account-access-server/call`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ input: { action: 'register', username, password: `${username}-password` } }) })
      const body = await response.json() as { accessToken?: string }
      if (!body.accessToken) throw new Error(`registration for ${username} failed`)
      return body.accessToken
    }
    const call = async (input: unknown, credential?: string) => {
      const response = await fetch(`${app.url}/business/team-groups-server/call`, { method: 'POST', headers: { 'content-type': 'application/json', ...(credential ? { authorization: `Bearer ${credential}` } : {}) }, body: JSON.stringify({ input }) })
      return { status: response.status, body: await response.json() }
    }
    const ownerToken = await register('roster-owner')
    const memberToken = await register('roster-member')
    const strangerToken = await register('roster-stranger')
    const members = (await call({ action: 'users', query: 'roster-member' }, ownerToken)).body as Array<{ id: string; username: string }>
    const member = members.find(user => user.username === 'roster-member')
    if (!member) throw new Error('the roster member did not appear in the user directory')

    const created = await call({ action: 'create', name: 'platform-team' }, ownerToken)
    checkpoint.equal(created.status, 200, JSON.stringify(created.body))
    const group = created.body as { id: string }
    checkpoint.equal((await call({ action: 'add-member', groupId: group.id, userId: member.id }, ownerToken)).status, 200)

    const mine = (await call({ action: 'my-groups' }, memberToken)).body as Array<{ id: string; memberCount: number }>
    checkpoint.equal(mine.length, 1)
    checkpoint.equal(mine[0].id, group.id)
    checkpoint.equal(mine[0].memberCount, 1)

    const owned = (await call({ action: 'my-groups' }, ownerToken)).body as unknown[]
    checkpoint.equal(owned.length, 1)
    checkpoint.deepEqual((await call({ action: 'my-groups' }, strangerToken)).body, [])
    checkpoint.equal((await call({ action: 'my-groups' })).status, 401)
  } finally {
    await app.close()
  }
})

for (const dialect of ['postgres', 'sqlite'] as const) flowTest(`team-groups settings persist across upgrades and enforce directory visibility on ${dialect}`, { category: 'business' }, async (flow, t) => {
  const { Pool } = await import('pg')
  const { DatabaseSync } = await import('node:sqlite')
  const root = await mkdtemp(join(tmpdir(), 'icode-groups-settings-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  if (dialect === 'postgres') await resetPluginStores()
  const receiver = await telemetryReceiver()
  t.after(() => receiver.close())
  const discover = bindObservedOperation(flow, () => receiver.records, {
    name: 'service.http.request', componentId: 'teams-business-host', terminal: 'ok',
    checkpoints: { hidden: { event: 'http.request.result', attributes: { 'http.response.status_code': 200 } } },
  })
  const dir = join(root, dialect)
  const sqliteFile = join(root, 'legacy-groups.sqlite')
  const dbConfig = dialect === 'postgres' ? testPgOptions() : { url: 'sqlite://' + sqliteFile }
  const startHost = () => createBusinessHost({ dataDir: dir, token: 'management', callToken: 'service', publicKey: keys.publicKey, authorizerComponentId: 'account-access-server', pg: dbConfig, controlUrl: receiver.url })
  let app = await startHost()
  try {
    await discover.checkpoint('hidden', async (checkpoint: Assertions) => {
      const install = async (componentId: string, pack: (version: string, file: string) => Promise<unknown>) => {
        const artifact = join(root, `${dialect}-${componentId}.json`)
        const version = componentId === 'account-access-server' ? '3.1.4' : '2.0.4'
        await pack(version, artifact)
        const bytes = await readFile(artifact)
        const release = { componentId, version, dependencies: JSON.parse(bytes.toString('utf8')).dependencies, type: 'feature', artifact: 'artifact.json', publisher: 'test', hostApi: JSON.parse(bytes.toString()).hostApi, sha256: sha256(bytes), signature: signRelease(keys.privateKey, componentId, version, sha256(bytes)) }
        const response = await fetch(`${app.url}/components/apply`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer management' }, body: JSON.stringify({ release, artifact: bytes.toString('base64') }) })
        if (response.status !== 200) throw new Error(`installing ${componentId} failed: ${await response.text()}`)
      }
      await install('account-access-server', packAccountService)
      await install('team-groups-server', packTeamGroupsService)
      const register = async (username: string) => {
        const response = await fetch(`${app.url}/business/account-access-server/call`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ input: { action: 'register', username, password: `${username}-password` } }) })
        return await response.json() as { userId: string; accessToken: string }
      }
      const call = async (input: unknown, credential: string) => {
        const headers = { 'content-type': 'application/json', authorization: `Bearer ${credential}` }
        traceHeaders(headers)
        const response = await fetch(`${app.url}/business/team-groups-server/call`, { method: 'POST', headers, body: JSON.stringify({ input }) })
        return { status: response.status, body: await response.json() as any }
      }
      const admin = await register(`admin-${dialect}`)
      const legacy = await call({ action: 'create', name: 'legacy-team' }, admin.accessToken)
      checkpoint.equal(legacy.status, 200)
      await app.close()
      if (dialect === 'postgres') {
        const pgPool = new Pool({ connectionString: testPgOptions().url, max: 1 })
        try {
          await pgPool.query('ALTER TABLE team_groups.groups DROP COLUMN color, DROP COLUMN join_policy, DROP COLUMN discoverable')
        } finally {
          await pgPool.end()
        }
      } else {
        const legacyDb = new DatabaseSync(sqliteFile)
        try {
          legacyDb.exec('ALTER TABLE team_groups__groups DROP COLUMN color')
          legacyDb.exec('ALTER TABLE team_groups__groups DROP COLUMN join_policy')
          legacyDb.exec('ALTER TABLE team_groups__groups DROP COLUMN discoverable')
        } finally {
          legacyDb.close()
        }
      }
      app = await startHost()
      const owner = await register(`owner-${dialect}`)
      const member = await register(`member-${dialect}`)
      const outsider = await register(`outsider-${dialect}`)

      const migrated = (await call({ action: 'list' }, admin.accessToken)).body
      checkpoint.equal(migrated[0].id, legacy.body.id)
      checkpoint.equal(migrated[0].discoverable, false)
      checkpoint.deepEqual((await call({ action: 'discover' }, outsider.accessToken)).body, [], 'upgrades do not publish existing teams')

      const defaultGroup = await call({ action: 'create', name: 'default-settings', description: 'Restricted directory' }, owner.accessToken)
      checkpoint.equal(defaultGroup.status, 200, JSON.stringify(defaultGroup.body))
      checkpoint.equal(defaultGroup.body.color, undefined)
      checkpoint.equal(defaultGroup.body.joinPolicy, 'invite')
      checkpoint.equal(defaultGroup.body.discoverable, false)
      checkpoint.deepEqual((await call({ action: 'discover' }, outsider.accessToken)).body, [], 'new teams are hidden by default')

      checkpoint.equal((await call({ action: 'add-member', groupId: defaultGroup.body.id, userId: admin.userId, role: 'admin' }, owner.accessToken)).status, 200)
      checkpoint.equal((await call({ action: 'add-member', groupId: defaultGroup.body.id, userId: member.userId, role: 'member' }, owner.accessToken)).status, 200)

      checkpoint.equal((await call({ action: 'update', groupId: defaultGroup.body.id, color: '#ff0000' }, owner.accessToken)).status, 400)
      checkpoint.equal((await call({ action: 'update', groupId: defaultGroup.body.id, color: 'neon-pink' }, owner.accessToken)).status, 400)
      checkpoint.equal((await call({ action: 'update', groupId: defaultGroup.body.id, joinPolicy: 'everyone' }, owner.accessToken)).status, 400)
      checkpoint.equal((await call({ action: 'update', groupId: defaultGroup.body.id, discoverable: 'yes' }, owner.accessToken)).status, 400)
      checkpoint.equal((await call({ action: 'update', groupId: defaultGroup.body.id, color: 'violet' }, member.accessToken)).status, 403)
      checkpoint.equal((await call({ action: 'update', groupId: defaultGroup.body.id, joinPolicy: 'open' }, outsider.accessToken)).status, 403)

      const updatedByAdmin = await call({ action: 'update', groupId: defaultGroup.body.id, color: 'teal', joinPolicy: 'approval', discoverable: true }, admin.accessToken)
      checkpoint.equal(updatedByAdmin.status, 200, JSON.stringify(updatedByAdmin.body))
      checkpoint.equal(updatedByAdmin.body.color, 'teal')
      checkpoint.equal(updatedByAdmin.body.joinPolicy, 'approval')
      checkpoint.equal(updatedByAdmin.body.discoverable, true)

      const listed = (await call({ action: 'list' }, member.accessToken)).body as Array<Record<string, unknown>>
      checkpoint.equal(listed[0]?.color, 'teal')
      checkpoint.equal(listed[0]?.joinPolicy, 'approval')
      checkpoint.equal(listed[0]?.discoverable, true)

      const discovered = (await call({ action: 'discover' }, outsider.accessToken)).body as Array<Record<string, unknown>>
      checkpoint.deepEqual(discovered.map(group => group.id), [defaultGroup.body.id])
      checkpoint.equal(discovered[0]?.color, 'teal')
      checkpoint.equal(discovered[0]?.joinPolicy, 'approval')
      checkpoint.equal(discovered[0]?.discoverable, true)

      const myGroups = (await call({ action: 'my-groups' }, member.accessToken)).body as Array<Record<string, unknown>>
      checkpoint.equal(myGroups[0]?.color, 'teal')
      checkpoint.equal(myGroups[0]?.joinPolicy, 'approval')
      checkpoint.equal(myGroups[0]?.discoverable, true)

      await app.close()
      app = await startHost()

      const afterRestart = (await call({ action: 'list' }, owner.accessToken)).body as Array<Record<string, unknown>>
      checkpoint.equal(afterRestart[0]?.color, 'teal')
      checkpoint.equal(afterRestart[0]?.joinPolicy, 'approval')
      checkpoint.equal(afterRestart[0]?.discoverable, true)

      const cleared = await call({ action: 'update', groupId: defaultGroup.body.id, color: '', joinPolicy: 'open', discoverable: false }, owner.accessToken)
      checkpoint.equal(cleared.status, 200)
      checkpoint.equal(cleared.body.color, undefined)
      checkpoint.equal(cleared.body.joinPolicy, 'open')
      checkpoint.equal(cleared.body.discoverable, false)
      const hidden = await discover.run(() => call({ action: 'discover' }, outsider.accessToken))
      checkpoint.equal(hidden.status, 200)
      checkpoint.deepEqual(hidden.body, [], 'a non-member must not discover a team after the owner turns off directory visibility')
      const [mine, directory] = await Promise.all([
        call({ action: 'list', query: 'DEFAULT', limit: 1 }, member.accessToken),
        call({ action: 'discover', offset: 0, limit: 1 }, outsider.accessToken),
      ])
      checkpoint.equal(mine.body.total, 1)
      checkpoint.equal(mine.body.groups[0].id, defaultGroup.body.id)
      checkpoint.equal(mine.body.groups[0].myRole, 'member')
      checkpoint.equal(mine.body.groups[0].discoverable, false)
      const revision = mine.body.revision
      checkpoint.ok(Number.isSafeInteger(revision))
      const emptyPage = { groups: [], total: 0, revision, offset: 0, limit: 1, hasMore: false }
      checkpoint.deepEqual(directory.body, emptyPage)
      for (const query of ['default-settings', 'RESTRICTED']) {
        checkpoint.deepEqual((await call({ action: 'discover', query, limit: 1 }, outsider.accessToken)).body, emptyPage)
      }
      checkpoint.equal((await call({ action: 'update', groupId: defaultGroup.body.id, discoverable: true }, member.accessToken)).status, 403)
      await app.close()
      app = await startHost()
      checkpoint.deepEqual((await call({ action: 'discover' }, outsider.accessToken)).body, [], 'hidden teams stay hidden after restart')
      checkpoint.equal((await call({ action: 'list' }, owner.accessToken)).body[0].id, defaultGroup.body.id)
      checkpoint.equal((await call({ action: 'my-groups' }, member.accessToken)).body[0].id, defaultGroup.body.id)
      checkpoint.equal((await call({ action: 'update', groupId: defaultGroup.body.id, discoverable: true }, admin.accessToken)).status, 200)
      const reopened = (await call({ action: 'discover', query: 'restricted', limit: 1 }, outsider.accessToken)).body
      checkpoint.equal(reopened.total, 1)
      checkpoint.equal(reopened.groups[0].id, defaultGroup.body.id)
      checkpoint.equal(reopened.groups[0].discoverable, true)
      checkpoint.equal(reopened.revision, revision + 1)
      checkpoint.deepEqual((await call({ action: 'discover' }, member.accessToken)).body, [], 'members only see their team in list')

      if (dialect === 'sqlite') {
        await app.close()
        const damaged = new DatabaseSync(sqliteFile)
        try {
          damaged.prepare("UPDATE team_groups__groups SET discoverable = 'false' WHERE id = ?").run(legacy.body.id)
        } finally {
          damaged.close()
        }
        await checkpoint.rejects(async () => { app = await startHost() }, /invalid group store/, 'invalid stored flags must never become public by truthiness')
      }
    })
  } finally {
    await app.close()
  }
})

// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { caseTest, checkpoint } from '../../../../engineering/testing/flow-test.js'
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

caseTest('team-groups optional color, joinPolicy and discoverable settings validate, persist and migrate cleanly on PG and SQLite', {
  category: 'unit',
  reason: 'Verifies optional group settings (color preset allowlist, joinPolicy, discoverable), authorization gates, read/list/discover exposure and idempotent upgrade migrations for pre-existing PG and SQLite databases.',
}, async t => {
  const { Pool } = await import('pg')
  const { DatabaseSync } = await import('node:sqlite')
  const root = await mkdtemp(join(tmpdir(), 'icode-groups-settings-'))
  t.after(() => rm(root, { recursive: true, force: true }))

  await resetPluginStores()

  for (const dialect of ['postgres', 'sqlite'] as const) {
    const dir = join(root, dialect)
    const sqliteFile = join(root, 'legacy-groups.sqlite')
    const dbConfig = dialect === 'postgres' ? testPgOptions() : { url: 'sqlite://' + sqliteFile }
    const startHost = () => createBusinessHost({ dataDir: dir, token: 'management', callToken: 'service', publicKey: keys.publicKey, authorizerComponentId: 'account-access-server', pg: dbConfig })
    let app = await startHost()
    try {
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
      const register = async (username: string) => {
        const response = await fetch(`${app.url}/business/account-access-server/call`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ input: { action: 'register', username, password: `${username}-password` } }) })
        return await response.json() as { userId: string; accessToken: string }
      }
      const call = async (input: unknown, credential?: string) => {
        const response = await fetch(`${app.url}/business/team-groups-server/call`, { method: 'POST', headers: { 'content-type': 'application/json', ...(credential ? { authorization: `Bearer ${credential}` } : {}) }, body: JSON.stringify({ input }) })
        return { status: response.status, body: await response.json() as any }
      }
      const owner = await register(`owner-${dialect}`)
      const admin = await register(`admin-${dialect}`)
      const member = await register(`member-${dialect}`)
      const outsider = await register(`outsider-${dialect}`)

      const defaultGroup = await call({ action: 'create', name: 'default-settings' }, owner.accessToken)
      checkpoint.equal(defaultGroup.status, 200, JSON.stringify(defaultGroup.body))
      checkpoint.equal(defaultGroup.body.color, undefined)
      checkpoint.equal(defaultGroup.body.joinPolicy, 'invite')
      checkpoint.equal(defaultGroup.body.discoverable, false)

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
    } finally {
      await app.close()
    }
  }
})

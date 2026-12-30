// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { randomUUID } from 'node:crypto'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Pool } from 'pg'
import { flowTest, type Assertions } from '../../../../engineering/testing/flow-test.js'
import { bindObservedOperation } from '../../../../engineering/testing/observed-operation-flow.js'
import { telemetryReceiver } from '../../../../engineering/testing/telemetry-receiver.js'
import { configureGroupAdministrators, resetPluginStores, testPgOptions } from '../../../../engineering/testing/service-pg.js'
import { traceHeaders } from '../../../../observability/telemetry/src/telemetry.js'
import { createBusinessHost } from '../../../../framework/service/business-host/src/runtime/server.js'
import { describePlugin } from '../../../../engineering/release/plugin-release.js'
import { packAccountService } from '../../../foundation/account-access/pack.js'
import { packTeamGroupsService } from '../../../foundation/team-groups/pack.js'
import { packProjectManagementService } from '../../../foundation/project-management/pack.js'

flowTest('team and project lifecycle protects both deletion entrances, ownership transfers, commits and concurrent writers', { category: 'business' }, async flow => {
  await resetPluginStores()
  const root = await mkdtemp(join(tmpdir(), 'icode-project-lifecycle-')), receiver = await telemetryReceiver()
  const pg = new Pool({ connectionString: testPgOptions().url, max: 4 })
  const options = { dataDir: join(root, 'host'), token: 'management', callToken: 'calls', authorizerComponentId: 'account-access-server', pg: testPgOptions(), controlUrl: receiver.url }
  let host = await createBusinessHost(options)
  let second: Awaited<ReturnType<typeof createBusinessHost>> | undefined
  const artifacts = new Map<string, Buffer>()
  const call = async (component: string, input: unknown, token?: string, target = host) => {
    const headers = { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) }; traceHeaders(headers)
    const response = await fetch(`${target.url}/business/${component}/call`, { method: 'POST', headers, body: JSON.stringify({ input }) })
    return { status: response.status, body: await response.json() as any }
  }
  const teamCall = (input: unknown, token: string, target = host) => call('team-groups-server', input, token, target)
  const projectCall = (input: unknown, token: string) => call('project-management-server', input, token)
  const install = async (component: string, target = host) => {
    const bytes = artifacts.get(component)!, release = describePlugin(bytes, { artifact: 'artifact.json', publisher: 'test' })
    const response = await fetch(`${target.url}/components/apply`, { method: 'POST', headers: { authorization: 'Bearer management', 'content-type': 'application/json' }, body: JSON.stringify({ release, artifact: bytes.toString('base64') }) })
    if (!response.ok) throw new Error(await response.text())
  }
  const observed = bindObservedOperation(flow, () => receiver.records, { name: 'service.http.request', componentId: 'teams-business-host', terminal: 'ok', checkpoints: { persisted: { event: 'http.request.result', attributes: { 'http.response.status_code': 200 } } } })
  try {
    await observed.checkpoint('persisted', async (a: Assertions) => {
      for (const [component, pack, version] of [['account-access-server', packAccountService, '3.1.4'], ['team-groups-server', packTeamGroupsService, '2.0.4'], ['project-management-server', packProjectManagementService, '1.0.7']] as const) {
        const path = join(root, `${component}.json`); await pack(version, path); artifacts.set(component, await readFile(path)); if (component !== 'project-management-server') await install(component)
      }
      const register = async (username: string) => (await call('account-access-server', { action: 'register', username, password: `${username}-password` })).body
      const owner = await register('team-owner'), business = await register('business-owner'), next = await register('next-owner'), ordinary = await register('ordinary'), arbitrator = await register('arbitrator')
      const teamOnly = (await teamCall({ action: 'create', name: 'Team only empty' }, owner.accessToken)).body
      a.equal((await teamCall({ action: 'delete', groupId: teamOnly.id }, owner.accessToken)).status, 200, 'team-only activation proves an empty provider set')
      await install('project-management-server')
      await configureGroupAdministrators(host.url, 'management', [arbitrator.userId])
      const team = (await observed.run(() => teamCall({ action: 'create', name: 'Lifecycle team' }, owner.accessToken))).body
      const joinTeam = async (user: any, groupId = team.id) => {
        a.equal((await teamCall({ action: 'add-member', groupId, userId: user.userId }, owner.accessToken)).status, 200)
      }
      await joinTeam(business); await joinTeam(next); await joinTeam(ordinary)
      const definition = (name: string, businessOwnerId = business.userId, visibility = 'team') => ({ name, description: '', businessOwnerId, visibility, repositories: [], resources: [] })
      const create = (name: string, groupId = team.id, businessOwnerId = business.userId, visibility = 'team') => ({ action: 'project.create', projectId: randomUUID(), teamId: groupId, operationId: randomUUID(), definition: definition(name, businessOwnerId, visibility) })
      const privateProject = create('私有项目'), publicProject = create('公开项目', team.id, business.userId, 'public')
      a.equal((await projectCall(privateProject, owner.accessToken)).status, 200)
      a.equal((await projectCall(publicProject, owner.accessToken)).status, 200)
      const durable = async () => JSON.stringify((await pg.query('SELECT id,team_id,document FROM project_management.projects ORDER BY id')).rows)
      const before = await durable(), memberCount = (await pg.query('SELECT count(*) FROM team_groups.members WHERE group_id=$1', [team.id])).rows[0].count
      for (const token of [owner.accessToken, arbitrator.accessToken]) {
        const deleted = await teamCall({ action: 'delete', groupId: team.id }, token)
        a.equal(deleted.status, 409); a.match(deleted.body.error, /私有项目/); a.match(deleted.body.error, /公开项目/)
        a.equal(deleted.body.error.includes(team.id), false)
      }
      a.equal(await durable(), before); a.equal((await pg.query('SELECT count(*) FROM team_groups.members WHERE group_id=$1', [team.id])).rows[0].count, memberCount)
      const refusedLeave = await teamCall({ action: 'leave-group', groupId: team.id }, business.accessToken)
      a.equal(refusedLeave.status, 409); a.match(refusedLeave.body.error, /私有项目/); a.match(refusedLeave.body.error, /移交给团队内其他成员/); a.equal(refusedLeave.body.error.includes(business.userId), false)
      a.equal((await teamCall({ action: 'remove-member', groupId: team.id, userId: business.userId }, owner.accessToken)).status, 409)
      a.equal((await teamCall({ action: 'remove-member', groupId: team.id, userId: next.userId }, ordinary.accessToken)).status, 403)
      a.equal((await teamCall({ action: 'leave-group', groupId: team.id }, ordinary.accessToken)).status, 200)
      await joinTeam(ordinary)
      a.equal((await teamCall({ action: 'remove-member', groupId: team.id, userId: ordinary.userId }, owner.accessToken)).status, 200)
      const transfer = (project: typeof privateProject) => ({ action: 'project.update', projectId: project.projectId, operationId: randomUUID(), expectedRevision: 1, definition: { ...project.definition, businessOwnerId: next.userId } })
      const privateTransfer = transfer(privateProject), publicTransfer = transfer(publicProject)
      a.equal((await projectCall(privateTransfer, owner.accessToken)).status, 403, 'team ownership does not grant project maintenance')
      a.equal((await projectCall(privateTransfer, business.accessToken)).status, 200)
      a.equal((await teamCall({ action: 'leave-group', groupId: team.id }, business.accessToken)).status, 409, 'all owned projects must be transferred')
      a.equal((await projectCall(publicTransfer, business.accessToken)).status, 200)
      a.equal((await projectCall(publicTransfer, business.accessToken)).status, 200, 'exact committed handover can be replayed')
      a.equal((await projectCall({ ...publicTransfer, definition: { ...publicTransfer.definition, name: 'changed retry' } }, business.accessToken)).status, 409)
      a.equal((await teamCall({ action: 'leave-group', groupId: team.id }, business.accessToken)).status, 200)
      a.equal((await projectCall(publicTransfer, business.accessToken)).status, 403)
      a.equal((await projectCall({ action: 'project.get', projectId: publicProject.projectId }, next.accessToken)).body.permissions.write, true)
      await joinTeam(business)

      const empty = (await teamCall({ action: 'create', name: 'Empty team' }, owner.accessToken)).body
      await host.close()
      second = await createBusinessHost({ ...options, dataDir: join(root, 'second') })
      for (const component of ['account-access-server', 'team-groups-server']) await install(component, second)
      a.equal((await teamCall({ action: 'delete', groupId: empty.id }, arbitrator.accessToken, second)).status, 200)
      await second.close(); second = undefined
      host = await createBusinessHost(options)

      const barrier = await pg.connect(), key = 730271
      const waitFor = async (fragment: string, role: string) => {
        const deadline = Date.now() + 4000
        while (Date.now() < deadline) {
          const result = await pg.query(`SELECT 1 FROM pg_stat_activity WHERE datname=current_database() AND application_name=$1 AND wait_event='advisory' AND position($2 in query)>0`, [role, fragment])
          if (result.rows.length) return
          await new Promise(resolve => setTimeout(resolve, 20))
        }
        throw new Error(`production statement did not reach PostgreSQL barrier: ${fragment}`)
      }
      const pause = async (schema: string, table: string, event: string) => {
        await pg.query(`CREATE OR REPLACE FUNCTION ${schema}.lifecycle_test_pause() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN PERFORM pg_advisory_xact_lock(${key}); RETURN CASE WHEN TG_OP='DELETE' THEN OLD ELSE NEW END; END $$`)
        await pg.query(`CREATE TRIGGER lifecycle_test_pause BEFORE ${event} ON ${schema}.${table} FOR EACH ROW EXECUTE FUNCTION ${schema}.lifecycle_test_pause()`)
        await barrier.query('SELECT pg_advisory_lock($1)', [key])
        return async () => { await barrier.query('SELECT pg_advisory_unlock($1)', [key]); await pg.query(`DROP TRIGGER lifecycle_test_pause ON ${schema}.${table}`) }
      }
      try {
        const raceTeam = (await teamCall({ action: 'create', name: 'Create wins' }, owner.accessToken)).body
        const racingCreate = create('创建提交中的项目', raceTeam.id, owner.userId)
        const resumeCreate = await pause('project_management', 'projects', 'INSERT')
        const creating = projectCall(racingCreate, owner.accessToken)
        await waitFor('INSERT INTO project_management.projects', 'icode-plugin-project-management-server')
        const deleting = teamCall({ action: 'delete', groupId: raceTeam.id }, owner.accessToken)
        await waitFor("pg_advisory_xact_lock(hashtext('team-groups-directory'))", 'icode-plugin-team-groups-server')
        await resumeCreate()
        a.equal((await creating).status, 200); a.equal((await deleting).status, 409)

        const deletedTeam = (await teamCall({ action: 'create', name: 'Delete wins' }, owner.accessToken)).body
        const tooLate = create('不能成为孤儿项目', deletedTeam.id, owner.userId)
        const resumeDelete = await pause('team_groups', 'groups', 'DELETE')
        const deleteFirst = teamCall({ action: 'delete', groupId: deletedTeam.id }, owner.accessToken)
        await waitFor('DELETE FROM "team_groups"."groups"', 'icode-plugin-team-groups-server')
        const createSecond = projectCall(tooLate, owner.accessToken)
        await waitFor('pg_advisory_xact_lock_shared', 'icode-plugin-project-management-server')
        await resumeDelete()
        a.equal((await deleteFirst).status, 200); a.equal((await createSecond).status, 404)
        a.equal((await pg.query('SELECT id FROM project_management.projects WHERE id=$1', [tooLate.projectId])).rows.length, 0)

        const transferTeam = (await teamCall({ action: 'create', name: 'Transfer race' }, owner.accessToken)).body
        await joinTeam(business, transferTeam.id); await joinTeam(next, transferTeam.id)
        const changing = create('移交并发项目', transferTeam.id)
        a.equal((await projectCall(changing, owner.accessToken)).status, 200)
        const resumeTransfer = await pause('project_management', 'projects', 'INSERT')
        const handingOver = projectCall(transfer(changing), business.accessToken)
        await waitFor('INSERT INTO project_management.projects', 'icode-plugin-project-management-server')
        const removingNewOwner = teamCall({ action: 'remove-member', groupId: transferTeam.id, userId: next.userId }, owner.accessToken)
        const leavingOldOwner = teamCall({ action: 'leave-group', groupId: transferTeam.id }, business.accessToken)
        await waitFor("pg_advisory_xact_lock(hashtext('team-groups-directory'))", 'icode-plugin-team-groups-server')
        await resumeTransfer()
        const handover = await handingOver
        a.equal((await removingNewOwner).status, 409)
        const overlappedLeave = await leavingOldOwner
        if (handover.status === 403) {
          a.equal(overlappedLeave.status, 200)
          a.match(handover.body.error, /project is not visible/)
          a.equal(handover.body.project, undefined)
        } else {
          a.equal(handover.status, 200, JSON.stringify(handover.body))
          a.equal(handover.body.project.businessOwnerId, next.userId)
        }
        a.ok([200, 409].includes(overlappedLeave.status), JSON.stringify(overlappedLeave.body))
        if (overlappedLeave.status === 409) a.equal((await teamCall({ action: 'leave-group', groupId: transferTeam.id }, business.accessToken)).status, 200)
        a.equal((await teamCall({ action: 'remove-member', groupId: transferTeam.id, userId: business.userId }, owner.accessToken)).status, 200)
        a.equal((await projectCall({ action: 'project.get', projectId: changing.projectId }, next.accessToken)).body.permissions.write, true)

        await joinTeam(ordinary)
        const unchanged = create('移除先提交项目', team.id, next.userId)
        a.equal((await projectCall(unchanged, owner.accessToken)).status, 200)
        const resumeRemove = await pause('team_groups', 'members', 'DELETE')
        const removeFirst = teamCall({ action: 'remove-member', groupId: team.id, userId: ordinary.userId }, owner.accessToken)
        await waitFor('DELETE FROM "team_groups"."members"', 'icode-plugin-team-groups-server')
        const transferSecond = projectCall({ ...transfer(unchanged), definition: { ...unchanged.definition, businessOwnerId: ordinary.userId } }, next.accessToken)
        await waitFor('pg_advisory_xact_lock_shared', 'icode-plugin-project-management-server')
        await resumeRemove()
        a.equal((await removeFirst).status, 200); a.equal((await transferSecond).status, 400)
        a.equal((await projectCall({ action: 'project.get', projectId: unchanged.projectId }, next.accessToken)).body.project.businessOwnerId, next.userId)
      } finally { await barrier.query('SELECT pg_advisory_unlock_all()'); barrier.release() }

      await pg.query(`CREATE FUNCTION team_groups.fail_lifecycle_confirm() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NOT NEW.pending THEN RAISE EXCEPTION 'injected index confirmation failure'; END IF; RETURN NEW; END $$`)
      await pg.query('CREATE TRIGGER fail_lifecycle_confirm BEFORE UPDATE ON team_groups.resource_references FOR EACH ROW EXECUTE FUNCTION team_groups.fail_lifecycle_confirm()')
      const pendingTeam = (await teamCall({ action: 'create', name: 'Pending confirmation' }, owner.accessToken)).body
      await joinTeam(next, pendingTeam.id)
      const pending = create('已提交待确认项目', pendingTeam.id, next.userId)
      const uncertain = await projectCall(pending, owner.accessToken)
      a.equal(uncertain.status, 503); a.match(uncertain.body.error, /项目已保存/)
      a.equal((await teamCall({ action: 'remove-member', groupId: pendingTeam.id, userId: next.userId }, owner.accessToken)).status, 409)
      await pg.query('DROP TRIGGER fail_lifecycle_confirm ON team_groups.resource_references')
      a.equal((await projectCall(pending, owner.accessToken)).status, 200)
      a.equal((await pg.query('SELECT count(*) FROM project_management.operations WHERE subject=$1 AND operation_id=$2', [owner.userId, pending.operationId])).rows[0].count, '1')
      a.equal((await projectCall({ action: 'project.get', projectId: pending.projectId }, next.accessToken)).body.project.revision, 1)

      const abandonedTeam = (await teamCall({ action: 'create', name: 'Uncommitted preparation' }, owner.accessToken)).body
      const abandoned = create('未提交项目准备', abandonedTeam.id, owner.userId)
      await pg.query(`CREATE FUNCTION project_management.fail_lifecycle_insert() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'injected document write failure'; END $$`)
      await pg.query('CREATE TRIGGER fail_lifecycle_insert BEFORE INSERT ON project_management.projects FOR EACH ROW EXECUTE FUNCTION project_management.fail_lifecycle_insert()')
      a.equal((await projectCall(abandoned, owner.accessToken)).status, 500)
      await pg.query('DROP TRIGGER fail_lifecycle_insert ON project_management.projects')
      a.equal((await pg.query('SELECT id FROM project_management.projects WHERE id=$1', [abandoned.projectId])).rows.length, 0)
      a.equal((await teamCall({ action: 'delete', groupId: abandonedTeam.id }, owner.accessToken)).status, 409)
      a.equal((await pg.query('SELECT confirmed FROM team_groups.resource_references WHERE resource_id=$1', [abandoned.projectId])).rows[0].confirmed, false)

      await host.close(); host = await createBusinessHost(options)
      a.equal((await pg.query('SELECT resource_id FROM team_groups.resource_references WHERE resource_id=$1', [abandoned.projectId])).rows.length, 0)
      a.equal((await teamCall({ action: 'delete', groupId: abandonedTeam.id }, owner.accessToken)).status, 200, 'only an absent, never-confirmed preparation is cleared')

      const incompletePath = join(root, 'incomplete-project.json')
      const incomplete = await packProjectManagementService('1.0.8', incompletePath)
      incomplete.files['implementation.js'] = incomplete.files['server.js']!
      incomplete.files['server.js'] = `import apply from './implementation.js';export const version='1.0.8';export default(ctx,config)=>apply(new Proxy(ctx,{get(target,key){if(key==='provide')return(id,service)=>{const initialize=service.initializeDependencies;service.initializeDependencies=(call,signal)=>initialize((peer,input)=>call(peer,input.action==='resources.page'?{...input,references:[]}:input),signal);return target.provide(id,service)};return Reflect.get(target,key,target)}}),config)`
      const incompleteBytes = Buffer.from(JSON.stringify(incomplete))
      const validDocuments = await durable()
      const refusedCandidate = await fetch(`${host.url}/components/apply`, { method: 'POST', headers: { authorization: 'Bearer management', 'content-type': 'application/json' }, body: JSON.stringify({ release: describePlugin(incompleteBytes, { artifact: 'artifact.json', publisher: 'test' }), artifact: incompleteBytes.toString('base64') }) })
      a.equal(refusedCandidate.status, 409); a.match(await refusedCandidate.text(), /catalogue is incomplete/)
      a.equal(await durable(), validDocuments)
      a.equal((await teamCall({ action: 'delete', groupId: team.id }, owner.accessToken)).status, 503)
      await host.close(); host = await createBusinessHost(options)
      a.equal(await durable(), validDocuments); a.equal((await teamCall({ action: 'delete', groupId: team.id }, owner.accessToken)).status, 409)

      await host.close()
      await pg.query('TRUNCATE team_groups.resource_references,team_groups.resource_catalogue,team_groups.resource_providers')
      host = await createBusinessHost(options)
      a.equal((await teamCall({ action: 'delete', groupId: team.id }, owner.accessToken)).status, 409)
      a.equal((await pg.query('SELECT ready FROM team_groups.resource_providers WHERE id=$1', ['project-management-server'])).rows[0].ready, true)
      a.equal((await teamCall({ action: 'remove-member', groupId: team.id, userId: next.userId }, owner.accessToken)).status, 409)

      await pg.query('ALTER TABLE team_groups.resource_references RENAME TO unavailable_resource_references')
      a.equal((await teamCall({ action: 'delete', groupId: team.id }, owner.accessToken)).status, 500, 'index query failure must not become an empty resource set')
      await pg.query('ALTER TABLE team_groups.unavailable_resource_references RENAME TO resource_references')
      await host.close()
      const confirmedRow = (await pg.query('SELECT id,team_id,document FROM project_management.projects WHERE id=$1', [publicProject.projectId])).rows[0]
      await pg.query('DELETE FROM project_management.projects WHERE id=$1', [publicProject.projectId])
      await a.rejects(createBusinessHost(options), /omits a protected resource/)
      a.equal((await pg.query('SELECT confirmed FROM team_groups.resource_references WHERE resource_id=$1', [publicProject.projectId])).rows[0].confirmed, true)
      a.equal((await pg.query('SELECT id FROM project_management.projects WHERE id=$1', [publicProject.projectId])).rows.length, 0, 'confirmed missing user data is reported rather than recreated')
      await pg.query('INSERT INTO project_management.projects(id,team_id,document) VALUES($1,$2,$3::jsonb)', [confirmedRow.id, confirmedRow.team_id, JSON.stringify(confirmedRow.document)])
      await pg.query("UPDATE project_management.projects SET document=jsonb_set(document,'{businessOwnerId}',to_jsonb($2::text)) WHERE id=$1", [pending.projectId, randomUUID()])
      const invalidOwner = await durable()
      await a.rejects(createBusinessHost(options), /负责人已不在团队内/)
      a.equal(await durable(), invalidOwner, 'initialization never repairs or deletes a malformed business document')
      second = await createBusinessHost({ ...options, dataDir: join(root, 'second') })
      try {
        a.equal((await teamCall({ action: 'delete', groupId: team.id }, owner.accessToken, second)).status, 503)
        a.equal((await teamCall({ action: 'leave-group', groupId: team.id }, business.accessToken, second)).status, 503)
      } finally { await second.close(); second = undefined }
      a.equal((await pg.query('SELECT ready FROM team_groups.resource_providers WHERE id=$1', ['project-management-server'])).rows[0].ready, false)
      await pg.query("UPDATE project_management.projects SET document=jsonb_set(document,'{businessOwnerId}',to_jsonb($2::text)) WHERE id=$1", [pending.projectId, next.userId])
      await pg.query('DELETE FROM team_groups.groups WHERE id=$1', [pendingTeam.id])
      const orphan = await durable()
      await a.rejects(createBusinessHost(options), /团队不存在/)
      a.equal(await durable(), orphan, 'an orphan remains explicit for a separate repair decision')
    })
  } finally {
    if (second) await second.close()
    await host.close(); await pg.end(); await receiver.close(); await rm(root, { recursive: true, force: true })
  }
})

for (const mysqlUrl of [undefined, ...(process.env.ICODE_TEST_MYSQL_URL ? [process.env.ICODE_TEST_MYSQL_URL] : [])]) {
  flowTest(`${mysqlUrl ? 'MySQL' : 'SQLite'} project ownership survives replay and host restart`, { category: 'business' }, async flow => {
    const root = await mkdtemp(join(tmpdir(), 'icode-project-lifecycle-')), receiver = await telemetryReceiver()

    const options = { dataDir: join(root, 'host'), token: 'management', callToken: 'calls', authorizerComponentId: 'account-access-server', pg: { url: mysqlUrl ?? 'sqlite://' + join(root, 'project.sqlite') }, controlUrl: receiver.url }
    let host = await createBusinessHost(options)
    const artifacts = new Map<string, Buffer>()
    const call = async (component: string, input: unknown, token?: string, target = host) => {
      const headers = { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) }; traceHeaders(headers)
      const response = await fetch(`${target.url}/business/${component}/call`, { method: 'POST', headers, body: JSON.stringify({ input }) })
      return { status: response.status, body: await response.json() as any }
    }
    const teamCall = (input: unknown, token: string, target = host) => call('team-groups-server', input, token, target)
    const projectCall = (input: unknown, token: string) => call('project-management-server', input, token)
    const install = async (component: string, target = host) => {
      const bytes = artifacts.get(component)!, release = describePlugin(bytes, { artifact: 'artifact.json', publisher: 'test' })
      const response = await fetch(`${target.url}/components/apply`, { method: 'POST', headers: { authorization: 'Bearer management', 'content-type': 'application/json' }, body: JSON.stringify({ release, artifact: bytes.toString('base64') }) })
      if (!response.ok) throw new Error(await response.text())
    }
    const observed = bindObservedOperation(flow, () => receiver.records, { name: 'service.http.request', componentId: 'teams-business-host', terminal: 'ok', checkpoints: { persisted: { event: 'http.request.result', attributes: { 'http.response.status_code': 200 } } } })
    try {
      await observed.checkpoint('persisted', async (a: Assertions) => {
        for (const [component, pack, version] of [['account-access-server', packAccountService, '3.1.4'], ['team-groups-server', packTeamGroupsService, '2.0.4'], ['project-management-server', packProjectManagementService, '1.0.7']] as const) {
          const path = join(root, `${component}.json`); await pack(version, path); artifacts.set(component, await readFile(path)); if (component !== 'project-management-server') await install(component)
        }
        const register = async (username: string) => (await call('account-access-server', { action: 'register', username: username + '-' + randomUUID().slice(0,8), password: `${username}-password` })).body
        const owner = await register('team-owner'), business = await register('business-owner'), next = await register('next-owner'), ordinary = await register('ordinary'), arbitrator = await register('arbitrator')
        const teamOnly = (await teamCall({ action: 'create', name: 'Temp ' + randomUUID() }, owner.accessToken)).body
        a.equal((await teamCall({ action: 'delete', groupId: teamOnly.id }, owner.accessToken)).status, 200, 'team-only activation proves an empty provider set')
        await install('project-management-server')
        await configureGroupAdministrators(host.url, 'management', [arbitrator.userId])
        const team = (await observed.run(() => teamCall({ action: 'create', name: 'Lifecycle ' + randomUUID() }, owner.accessToken))).body
        const joinTeam = async (user: any, groupId = team.id) => {
          a.equal((await teamCall({ action: 'add-member', groupId, userId: user.userId }, owner.accessToken)).status, 200)
        }
        await joinTeam(business); await joinTeam(next); await joinTeam(ordinary)
        const definition = (name: string, businessOwnerId = business.userId, visibility = 'team') => ({ name, description: '', businessOwnerId, visibility, repositories: [], resources: [] })
        const create = (name: string, groupId = team.id, businessOwnerId = business.userId, visibility = 'team') => ({ action: 'project.create', projectId: randomUUID(), teamId: groupId, operationId: randomUUID(), definition: definition(name, businessOwnerId, visibility) })
        const privateProject = {
          ...create('私有项目'),
          definition: {
            ...definition('私有项目'),
            repositories: [{
              repositoryId: 'primary',
              remoteUrl: 'https://github.com/Example-Org/Sample-Project.git',
              identity: 'github.com/Example-Org/Sample-Project',
              defaultBranch: 'main',
            }],
          },
        }
        const publicProject = create('公开项目', team.id, business.userId, 'public')
        const first = await projectCall(privateProject, owner.accessToken)
        a.equal(first.status, 200, JSON.stringify(first.body))
        a.equal(first.body.project.repositories[0].defaultBranch, 'main')
        a.equal((await projectCall(publicProject, owner.accessToken)).status, 200)
        const replay = await projectCall(privateProject, owner.accessToken)
        a.equal(replay.status, 200)
        a.equal(replay.body.project.revision, 1)
        const outsider = await register('outsider')
        a.equal((await projectCall({ action: 'project.star', projectId: privateProject.projectId, starred: true }, outsider.accessToken)).status, 403)
        a.equal((await projectCall({ action: 'project.star', projectId: randomUUID(), starred: true }, owner.accessToken)).status, 404)
        const starredPrivate = await projectCall({ action: 'project.star', projectId: privateProject.projectId, starred: true }, business.accessToken)
        a.equal(starredPrivate.status, 200)
        a.equal(starredPrivate.body.starred, true)
        a.equal((await projectCall({ action: 'project.star', projectId: privateProject.projectId, starred: true }, business.accessToken)).status, 200)
        const starredPublic = await projectCall({ action: 'project.star', projectId: publicProject.projectId, starred: true }, outsider.accessToken)
        a.equal(starredPublic.status, 200)
        a.equal(starredPublic.body.starred, true)
        a.equal((await projectCall({ action: 'project.get', projectId: privateProject.projectId }, business.accessToken)).body.starred, true)
        a.equal((await projectCall({ action: 'project.get', projectId: privateProject.projectId }, owner.accessToken)).body.starred, false)
        const businessList = (await projectCall({ action: 'project.list' }, business.accessToken)).body.projects as Array<{ project: { projectId: string; repositories: Array<{ defaultBranch?: string }> }; starred?: boolean }>
        a.equal(businessList.find(item => item.project.projectId === privateProject.projectId)?.starred, true)
        a.equal(businessList.find(item => item.project.projectId === privateProject.projectId)?.project.repositories[0]?.defaultBranch, 'main')
        a.equal(businessList.find(item => item.project.projectId === publicProject.projectId)?.starred, false)
        const outsiderList = (await projectCall({ action: 'project.list' }, outsider.accessToken)).body.projects as Array<{ project: { projectId: string }; starred?: boolean }>
        a.equal(outsiderList.find(item => item.project.projectId === publicProject.projectId)?.starred, true)
        await host.close()
        host = await createBusinessHost(options)
        const read = await projectCall({ action: 'project.get', projectId: privateProject.projectId }, business.accessToken)
        a.equal(read.status, 200)
        a.equal(read.body.project.businessOwnerId, business.userId)
        a.equal(read.body.project.repositories[0].defaultBranch, 'main')
        a.equal(read.body.starred, true)
        a.equal((await projectCall({ action: 'project.star', projectId: privateProject.projectId, starred: false }, business.accessToken)).status, 200)
        a.equal((await projectCall({ action: 'project.get', projectId: privateProject.projectId }, business.accessToken)).body.starred, false)
        a.equal((await teamCall({ action: 'delete', groupId: team.id }, owner.accessToken)).status, 409)
      })
    } finally {
      await host.close()
      await receiver.close()
      await rm(root, { recursive: true, force: true })
    }
  })
}

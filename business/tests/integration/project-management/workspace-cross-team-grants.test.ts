// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { generateKeyPairSync, randomBytes, randomUUID } from 'node:crypto'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Pool } from 'pg'
import { caseTest, checkpoint, flowTest, type Assertions } from '../../../../engineering/testing/flow-test.js'
import { bindObservedOperation } from '../../../../engineering/testing/observed-operation-flow.js'
import { telemetryReceiver } from '../../../../engineering/testing/telemetry-receiver.js'
import { configureGroupAdministrators, testPgOptions } from '../../../../engineering/testing/service-pg.js'
import { traceHeaders } from '../../../../observability/telemetry/src/telemetry.js'
import { createBusinessHost } from '../../../../framework/service/business-host/src/runtime/server.js'
import { createExtensionRegistry } from '../../../../framework/shared/plugin-contracts/extensions.js'
import { sha256, signRelease } from '../../../../engineering/release/src/releases.js'
import { packAccountService } from '../../../foundation/account-access/src/service/pack.js'
import { packTeamGroupsService } from '../../../foundation/team-groups/src/service/pack.js'
import { packProjectManagementService } from '../../../foundation/project-management/src/service/pack.js'
import {
  ROLE_CAPABILITY_EXTENSION_POINT,
  ROLE_CAPABILITY_EXTENSION_VERSION,
  checkedRoleCapabilityDeclaration,
  isValidRoleCapabilityKey,
  resolveDeclarativeCapabilities,
  type RoleCapabilityDeclaration,
} from '@icode-teams/plugin-sdk/foundation/identity'
import {
  defaultMemberCapabilities,
  projectCapabilities,
} from '../../../foundation/project-management/src/shared/built-in-capabilities.js'
import { createProjectTables } from '../../../foundation/project-management/src/service/schema.js'
import { collectDeclaredRoleCapabilities } from '../../../foundation/project-management/src/service/project-roles.js'
import { projectMembersPage } from '../../../foundation/project-management/src/service/project-members.js'
import { TeamConnectionAccess } from '../../../domain/enterprise-connections/src/service/team-access.js'
import { workbenchProjects } from '../../../domain/team-collaboration/src/client/ui/workbench-data.js'
import type { UiMountContext } from '@icode-teams/plugin-sdk/ui'
import { command as validateProjectCommand } from '../../../foundation/project-management/src/shared/validation.js'

caseTest('declarative roleCapabilities contract validates and resolves custom capabilities alongside built-ins', {
  category: 'unit',
  reason: 'Verifies declarative RoleCapabilityDeclaration validation, extension registry collection, command capability checks, and resolveDeclarativeCapabilities determinism.',
}, async () => {
  const customDecl: RoleCapabilityDeclaration = checkedRoleCapabilityDeclaration({
    id: 'analytics.dashboard.manage',
    domain: 'analytics',
    title: 'Manage Analytics Dashboards',
    defaultMember: false,
  })
  const defaultDecl: RoleCapabilityDeclaration = checkedRoleCapabilityDeclaration({
    id: 'analytics.dashboard.read',
    domain: 'analytics',
    title: 'Read Analytics Dashboards',
    defaultMember: true,
  })
  checkpoint.equal(isValidRoleCapabilityKey(customDecl.id), true)
  checkpoint.equal(isValidRoleCapabilityKey('INVALID.CAP'), false)
  checkpoint.throws(() => checkedRoleCapabilityDeclaration({ id: 'bad', domain: 'x', title: 'Bad' }), /invalid role capability id/)

  const extensions = createExtensionRegistry(() => ({
    contractVersion: 1,
    revision: 1,
    entries: [{
      componentId: 'analytics-server',
      version: '1.0.0',
      point: ROLE_CAPABILITY_EXTENSION_POINT,
      pointVersion: ROLE_CAPABILITY_EXTENSION_VERSION,
      active: true,
      metadata: { roleCapabilities: [customDecl, defaultDecl] },
    }],
  }))

  const collected = collectDeclaredRoleCapabilities(extensions)
  checkpoint.equal(collected.allCapabilities.includes('analytics.dashboard.manage'), true)
  checkpoint.equal(collected.allCapabilities.includes('analytics.dashboard.read'), true)
  checkpoint.equal(collected.defaultMemberCapabilities.includes('analytics.dashboard.read'), true)
  checkpoint.equal(collected.defaultMemberCapabilities.includes('analytics.dashboard.manage'), false)

  const parsed = validateProjectCommand({
    action: 'project.roles.create',
    operationId: 'op-decl-1',
    projectId: 'proj-1',
    expectedRevision: 0,
    roleId: 'analyst-lead',
    name: 'Analytics Lead',
    description: 'Declarative role',
    capabilities: ['analytics.dashboard.manage', 'env.manage'],
  }, { declaredCapabilities: collected.allCapabilities })
  checkpoint.equal(parsed.action, 'project.roles.create')
  if (parsed.action === 'project.roles.create') {
    checkpoint.deepEqual(parsed.capabilities, ['env.manage', 'analytics.dashboard.manage'])
  }

  const resolvedMember = resolveDeclarativeCapabilities({
    defaultCapabilities: collected.defaultMemberCapabilities,
    roleCapabilitiesByRoleId: new Map([['analyst-lead', ['analytics.dashboard.manage']]]),
    assignedRoleIds: ['analyst-lead'],
  })
  checkpoint.equal(resolvedMember.includes('analytics.dashboard.read'), true)
  checkpoint.equal(resolvedMember.includes('analytics.dashboard.manage'), true)
  checkpoint.equal(resolvedMember.includes('env.use'), true)

  const resolvedOwner = resolveDeclarativeCapabilities({
    defaultCapabilities: collected.defaultMemberCapabilities,
    roleCapabilitiesByRoleId: new Map(),
    assignedRoleIds: [],
    isOwner: true,
    allDeclaredCapabilities: collected.allCapabilities,
  })
  for (const cap of [...projectCapabilities, 'analytics.dashboard.read', 'analytics.dashboard.manage']) {
    checkpoint.equal(resolvedOwner.includes(cap), true)
  }
})

flowTest('workspace container supports owner_team_id backfill, cross-team space_grants, immediate revocation, declarative capabilities and 0-repository containers', {
  category: 'business',
  timeout: 120000,
}, async flow => {
  const managementToken = randomUUID(), serviceToken = randomUUID()
  const directory = await mkdtemp(join(tmpdir(), 'icode-workspace-grants-'))
  const receiver = await telemetryReceiver()
  const root = new Pool({ connectionString: testPgOptions().url })
  const dbName = `workspace_grants_${randomBytes(6).toString('hex')}`
  const migrationDbName = `workspace_mig_${randomBytes(6).toString('hex')}`
  const dbUrl = new URL(testPgOptions().url)
  dbUrl.pathname = `/${dbName}`
  const migrationDbUrl = new URL(testPgOptions().url)
  migrationDbUrl.pathname = `/${migrationDbName}`
  const signing = generateKeyPairSync('ed25519', {
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  })
  await root.query(`CREATE DATABASE "${dbName}"`)
  await root.query(`CREATE DATABASE "${migrationDbName}"`)
  const migrationPool = new Pool({ connectionString: migrationDbUrl.href })
  let host: Awaited<ReturnType<typeof createBusinessHost>> | undefined

  try {
    const observed = bindObservedOperation(flow, () => receiver.records, {
      name: 'projects.project.grants.upsert',
      componentId: 'project-management-server',
      terminal: 'ok',
      parentOperations: [
        { name: 'service.http.request', componentId: 'teams-business-host' },
        { name: 'business.request', componentId: 'project-management-server' },
        { name: 'service.business.call', componentId: 'project-management-server' },
      ],
      checkpoints: {
        verified: { event: 'project.grants.updated', attributes: { action: 'project.grants.upsert' } },
      },
    })

    await observed.checkpoint('verified', async (a: Assertions) => {
      const legacyTeamId = randomUUID()
      const legacyOwnerId = randomUUID()
      const legacyProjectId = randomUUID()
      await migrationPool.query('CREATE SCHEMA IF NOT EXISTS project_management')
      await migrationPool.query('CREATE TABLE project_management.projects (id text PRIMARY KEY, team_id text NOT NULL, document jsonb NOT NULL)')
      await migrationPool.query(
        'INSERT INTO project_management.projects (id, team_id, document) VALUES ($1, $2, $3::jsonb)',
        [
          legacyProjectId,
          legacyTeamId,
          JSON.stringify({
            projectId: legacyProjectId,
            teamId: legacyTeamId,
            name: 'Legacy Pre-Migration Project',
            description: 'Backfill test',
            businessOwnerId: legacyOwnerId,
            visibility: 'team',
            repositories: [],
            resources: [],
            revision: 1,
            createdAt: '2026-12-01T00:00:00.000Z',
            updatedAt: '2026-12-01T00:00:00.000Z',
          }),
        ],
      )

      const pgAdapter = {
        dialect: 'postgres' as const,
        schema: 'project_management',
        query: async <Row = Record<string, unknown>>(sql: string, values?: unknown[]) => {
          const res = await migrationPool.query(sql, values)
          return { rows: res.rows as Row[], rowCount: res.rowCount }
        },
        transaction: async <T>(run: (tx: { dialect: 'postgres'; schema: string; query: <Row = Record<string, unknown>>(sql: string, values?: unknown[]) => Promise<{ rows: Row[]; rowCount: number | null }> }) => Promise<T>) => run({
          dialect: 'postgres',
          schema: 'project_management',
          query: async <Row = Record<string, unknown>>(sql: string, values?: unknown[]) => {
            const res = await migrationPool.query(sql, values)
            return { rows: res.rows as Row[], rowCount: res.rowCount }
          },
        }),
      }
      await createProjectTables(pgAdapter)
      await createProjectTables(pgAdapter)
      const backfilled = await migrationPool.query<{ id: string; team_id: string; owner_team_id: string }>(
        'SELECT id, team_id, owner_team_id FROM project_management.projects WHERE id = $1',
        [legacyProjectId],
      )
      a.equal(backfilled.rows.length, 1)
      a.equal(backfilled.rows[0]!.owner_team_id, legacyTeamId)

      host = await createBusinessHost({
        dataDir: directory,
        token: managementToken,
        callToken: serviceToken,
        publicKey: signing.publicKey,
        authorizerComponentId: 'account-access-server',
        pg: { ...testPgOptions(), url: dbUrl.href },
        controlUrl: receiver.url,
      })

      const request = async (path: string, input: unknown, token?: string) => {
        const headers = { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) }
        traceHeaders(headers)
        const response = await fetch(`${host!.url}${path}`, { method: 'POST', headers, body: JSON.stringify(input) })
        return { status: response.status, body: await response.json() as any }
      }
      const call = (component: string, input: unknown, token?: string) =>
        request(`/business/${component}/call`, { input }, token)

      for (const [componentId, version, pack] of [
        ['account-access-server', '4.0.15', packAccountService],
        ['team-groups-server', '2.0.4', packTeamGroupsService],
        ['project-management-server', '1.0.7', packProjectManagementService],
      ] as const) {
        const file = join(directory, `${componentId}.json`)
        await pack(version, file)
        const bytes = await readFile(file)
        const artifact = JSON.parse(bytes.toString())
        const release = {
          componentId,
          version,
          dependencies: artifact.dependencies,
          type: 'feature',
          artifact: 'artifact.json',
          publisher: 'test',
          hostApi: artifact.hostApi,
          sha256: sha256(bytes),
          signature: signRelease(signing.privateKey, componentId, version, sha256(bytes)),
        }
        const installed = await request('/components/apply', { release, artifact: bytes.toString('base64') }, managementToken)
        a.equal(installed.status, 200, JSON.stringify(installed.body))
      }

      const register = async (username: string) =>
        (await call('account-access-server', { action: 'register', username, password: randomUUID() })).body
      const ownerA = await register('grants-owner-a')
      const ownerB = await register('grants-owner-b')
      const memberB = await register('grants-member-b')
      const directUser = await register('grants-direct-user')

      await configureGroupAdministrators(host.url, managementToken, [ownerA.userId, ownerB.userId])
      const teamA = (await call('team-groups-server', { action: 'create', name: 'Owner Team A' }, ownerA.accessToken)).body
      const teamB = (await call('team-groups-server', { action: 'create', name: 'Partner Team B' }, ownerB.accessToken)).body
      a.equal((await call('team-groups-server', { action: 'add-member', groupId: teamB.id, userId: memberB.userId }, ownerB.accessToken)).status, 200)

      const privateProjectId = randomUUID()
      const publicProjectId = randomUUID()
      const zeroRepoOmittedId = randomUUID()

      const createdPrivate = await call('project-management-server', {
        action: 'project.create',
        projectId: privateProjectId,
        teamId: teamA.id,
        operationId: randomUUID(),
        definition: {
          name: 'Cross-Team Private Space',
          description: '0-repo explicit empty',
          businessOwnerId: ownerA.userId,
          visibility: 'team',
          repositories: [],
          resources: [],
        },
      }, ownerA.accessToken)
      a.equal(createdPrivate.status, 200, JSON.stringify(createdPrivate.body))
      a.equal(createdPrivate.body.project.ownerTeamId, teamA.id)
      a.deepEqual(createdPrivate.body.project.repositories, [])

      const createdOmittedRepos = await call('project-management-server', {
        action: 'project.create',
        projectId: zeroRepoOmittedId,
        teamId: teamA.id,
        operationId: randomUUID(),
        definition: {
          name: 'Zero Repo Omitted Space',
          description: 'No repositories field supplied',
          businessOwnerId: ownerA.userId,
          visibility: 'team',
          resources: [],
        },
      }, ownerA.accessToken)
      a.equal(createdOmittedRepos.status, 200, JSON.stringify(createdOmittedRepos.body))
      a.deepEqual(createdOmittedRepos.body.project.repositories, [])
      a.equal(createdOmittedRepos.body.project.ownerTeamId, teamA.id)

      const updatedOmittedRepos = await call('project-management-server', {
        action: 'project.update',
        projectId: zeroRepoOmittedId,
        expectedRevision: 1,
        operationId: randomUUID(),
        definition: {
          name: 'Zero Repo Omitted Space Updated',
          description: 'Updated without repositories field',
          businessOwnerId: ownerA.userId,
          visibility: 'team',
          resources: [],
        },
      }, ownerA.accessToken)
      a.equal(updatedOmittedRepos.status, 200, JSON.stringify(updatedOmittedRepos.body))
      a.deepEqual(updatedOmittedRepos.body.project.repositories, [])

      const zeroRepoAccess = await call('project-management-server', {
        action: 'project.access.resolve',
        projectId: zeroRepoOmittedId,
      }, ownerA.accessToken)
      a.equal(zeroRepoAccess.status, 200)
      a.equal(zeroRepoAccess.body.ownerTeamId, teamA.id)
      a.equal(zeroRepoAccess.body.access, 'member')

      const zeroRepoSearch = await call('project-management-server', {
        action: 'project.search',
        query: 'Omitted Space',
        limit: 10,
      }, ownerA.accessToken)
      a.equal(zeroRepoSearch.status, 200)
      a.deepEqual(zeroRepoSearch.body.projects.map((item: any) => item.project.projectId), [zeroRepoOmittedId])

      const createdPublic = await call('project-management-server', {
        action: 'project.create',
        projectId: publicProjectId,
        teamId: teamA.id,
        operationId: randomUUID(),
        definition: {
          name: 'Cross-Team Public Space',
          description: 'Public container',
          businessOwnerId: ownerA.userId,
          visibility: 'public',
          repositories: [],
          resources: [],
        },
      }, ownerA.accessToken)
      a.equal(createdPublic.status, 200, JSON.stringify(createdPublic.body))

      a.equal((await call('project-management-server', { action: 'project.access.resolve', projectId: privateProjectId }, memberB.accessToken)).status, 403)
      a.equal((await call('project-management-server', { action: 'project.get', projectId: privateProjectId }, memberB.accessToken)).status, 403)
      a.equal((await call('project-management-server', { action: 'project.access.resolve', projectId: privateProjectId }, directUser.accessToken)).status, 403)

      const publicBeforeGrant = await call('project-management-server', { action: 'project.access.resolve', projectId: publicProjectId }, memberB.accessToken)
      a.equal(publicBeforeGrant.status, 200)
      a.equal(publicBeforeGrant.body.access, 'public')
      a.deepEqual(publicBeforeGrant.body.capabilities, [])

      a.equal((await call('project-management-server', {
        action: 'project.roles.create',
        projectId: privateProjectId,
        expectedRevision: 0,
        operationId: randomUUID(),
        roleId: 'env-admin',
        name: 'Env Admin',
        description: 'Environment admin',
        capabilities: ['env.manage'],
      }, ownerA.accessToken)).status, 200)
      a.equal((await call('project-management-server', {
        action: 'project.roles.create',
        projectId: privateProjectId,
        expectedRevision: 1,
        operationId: randomUUID(),
        roleId: 'space-manager',
        name: 'Space Manager',
        description: 'Delegated manager',
        capabilities: ['project.manage', 'env.manage'],
      }, ownerA.accessToken)).status, 200)

      const grantTeamRes = await observed.run(() => call('project-management-server', {
        action: 'project.grants.upsert',
        projectId: privateProjectId,
        expectedRevision: 2,
        operationId: randomUUID(),
        granteeKind: 'team',
        granteeId: teamB.id,
        roleIds: ['env-admin'],
      }, ownerA.accessToken))
      a.equal(grantTeamRes.status, 200, JSON.stringify(grantTeamRes.body))
      a.equal(grantTeamRes.body.revision, 3)
      a.equal(grantTeamRes.body.grants.length, 1)
      a.equal(grantTeamRes.body.grants[0].granteeKind, 'team')
      a.equal(grantTeamRes.body.grants[0].granteeId, teamB.id)
      a.deepEqual(grantTeamRes.body.grants[0].roleIds, ['env-admin'])

      const grantUserRes = await call('project-management-server', {
        action: 'project.grants.upsert',
        projectId: privateProjectId,
        expectedRevision: 3,
        operationId: randomUUID(),
        granteeKind: 'user',
        granteeId: directUser.userId,
        roleIds: ['space-manager'],
      }, ownerA.accessToken)
      a.equal(grantUserRes.status, 200, JSON.stringify(grantUserRes.body))
      a.equal(grantUserRes.body.revision, 4)
      a.equal(grantUserRes.body.grants.length, 2)

      const missingTeamGrant = await call('project-management-server', {
        action: 'project.grants.upsert',
        projectId: privateProjectId,
        expectedRevision: 4,
        operationId: randomUUID(),
        granteeKind: 'team',
        granteeId: randomUUID(),
        roleIds: ['env-admin'],
      }, ownerA.accessToken)
      a.equal(missingTeamGrant.status, 404, JSON.stringify(missingTeamGrant.body))

      const invalidTeamGrant = await call('project-management-server', {
        action: 'project.grants.upsert',
        projectId: privateProjectId,
        expectedRevision: 4,
        operationId: randomUUID(),
        granteeKind: 'team',
        granteeId: 'not-a-uuid-team',
        roleIds: ['env-admin'],
      }, ownerA.accessToken)
      a.equal(invalidTeamGrant.status, 400, JSON.stringify(invalidTeamGrant.body))

      const ownerMembersSearch = await call('project-management-server', {
        action: 'project.members.search',
        projectId: privateProjectId,
        limit: 20,
      }, ownerA.accessToken)
      a.equal(ownerMembersSearch.status, 200, JSON.stringify(ownerMembersSearch.body))
      a.equal(ownerMembersSearch.body.members.some((m: any) => m.userId === ownerA.userId), true)
      a.equal(ownerMembersSearch.body.members.some((m: any) => m.userId === directUser.userId), true)

      const memberBMembersSearch = await call('project-management-server', {
        action: 'project.members.search',
        projectId: privateProjectId,
        limit: 20,
      }, memberB.accessToken)
      a.equal(memberBMembersSearch.status, 200, JSON.stringify(memberBMembersSearch.body))
      a.equal(memberBMembersSearch.body.members.some((m: any) => m.userId === memberB.userId), true)
      a.equal(memberBMembersSearch.body.members.some((m: any) => m.userId === directUser.userId), true)

      const directUserMembersSearch = await call('project-management-server', {
        action: 'project.members.search',
        projectId: privateProjectId,
        limit: 20,
      }, directUser.accessToken)
      a.equal(directUserMembersSearch.status, 200, JSON.stringify(directUserMembersSearch.body))
      a.equal(directUserMembersSearch.body.members.some((m: any) => m.userId === directUser.userId), true)

      const secretSourceProjectId = randomUUID()
      a.equal((await call('project-management-server', {
        action: 'project.create',
        projectId: secretSourceProjectId,
        teamId: teamA.id,
        operationId: randomUUID(),
        definition: {
          name: 'Secret Team A Source Project',
          description: 'Not shared with directUser',
          businessOwnerId: ownerA.userId,
          visibility: 'team',
          repositories: [],
          resources: [],
        },
      }, ownerA.accessToken)).status, 200)
      a.equal((await call('project-management-server', {
        action: 'project.roles.create',
        projectId: secretSourceProjectId,
        expectedRevision: 0,
        operationId: randomUUID(),
        roleId: 'secret-role',
        name: 'Secret Role',
        description: 'Should not be importable by cross-team manager without access',
        capabilities: ['env.manage'],
      }, ownerA.accessToken)).status, 200)

      const unauthorizedImport = await call('project-management-server', {
        action: 'project.roles.import',
        projectId: privateProjectId,
        expectedRevision: 4,
        operationId: randomUUID(),
        sourceProjectId: secretSourceProjectId,
      }, directUser.accessToken)
      a.equal(unauthorizedImport.status, 403, JSON.stringify(unauthorizedImport.body))

      const listedGrants = await call('project-management-server', { action: 'project.grants.list', projectId: privateProjectId }, memberB.accessToken)
      a.equal(listedGrants.status, 200)
      a.equal(listedGrants.body.grants.length, 2)

      const memberBAccess = await call('project-management-server', { action: 'project.access.resolve', projectId: privateProjectId }, memberB.accessToken)
      a.equal(memberBAccess.status, 200, JSON.stringify(memberBAccess.body))
      a.equal(memberBAccess.body.access, 'member')
      a.equal(memberBAccess.body.ownerTeamId, teamA.id)
      a.deepEqual(memberBAccess.body.roleIds, ['member', 'env-admin'])
      a.equal(memberBAccess.body.capabilities.includes('env.manage'), true)
      for (const cap of defaultMemberCapabilities) {
        a.equal(memberBAccess.body.capabilities.includes(cap), true)
      }
      a.equal(memberBAccess.body.permissions.contribute, true)
      a.equal(memberBAccess.body.permissions.manage, false)

      const memberBGet = await call('project-management-server', { action: 'project.get', projectId: privateProjectId }, memberB.accessToken)
      a.equal(memberBGet.status, 200)
      a.equal(memberBGet.body.access, 'member')
      a.equal(memberBGet.body.permissions.write, false)

      const memberBList = await call('project-management-server', { action: 'project.list' }, memberB.accessToken)
      a.equal(memberBList.status, 200)
      const memberBPrivateItem = memberBList.body.projects.find((item: any) => item.project.projectId === privateProjectId)
      a.ok(memberBPrivateItem)
      a.equal(memberBPrivateItem.access, 'member')
      a.equal(memberBPrivateItem.permissions.write, false)

      const memberBMembership = await call('project-management-server', {
        action: 'project.membership',
        projectId: privateProjectId,
        subjects: [ownerA.userId, memberB.userId, directUser.userId],
      }, memberB.accessToken)
      a.equal(memberBMembership.status, 200)
      a.deepEqual(memberBMembership.body.subjects.map((entry: any) => entry.eligible), [true, true, true])

      a.equal((await call('project-management-server', {
        action: 'project.grants.revoke',
        projectId: privateProjectId,
        expectedRevision: 4,
        operationId: randomUUID(),
        granteeKind: 'user',
        granteeId: directUser.userId,
      }, memberB.accessToken)).status, 403)

      const directUserAccess = await call('project-management-server', { action: 'project.access.resolve', projectId: privateProjectId }, directUser.accessToken)
      a.equal(directUserAccess.status, 200)
      a.equal(directUserAccess.body.access, 'member')
      a.equal(directUserAccess.body.permissions.manage, true)
      a.equal(directUserAccess.body.capabilities.includes('project.manage'), true)

      const directUserList = await call('project-management-server', { action: 'project.list' }, directUser.accessToken)
      const directPrivateItem = directUserList.body.projects.find((item: any) => item.project.projectId === privateProjectId)
      a.ok(directPrivateItem)
      a.equal(directPrivateItem.permissions.write, true)

      const directUserUpdate = await call('project-management-server', {
        action: 'project.update',
        projectId: privateProjectId,
        expectedRevision: 1,
        operationId: randomUUID(),
        definition: {
          name: 'Cross-Team Private Space',
          description: 'Updated by directly granted manager',
          businessOwnerId: ownerA.userId,
          visibility: 'team',
          repositories: [],
          resources: [],
        },
      }, directUser.accessToken)
      a.equal(directUserUpdate.status, 200, JSON.stringify(directUserUpdate.body))

      const revokeTeamRes = await call('project-management-server', {
        action: 'project.grants.revoke',
        projectId: privateProjectId,
        expectedRevision: 4,
        operationId: randomUUID(),
        granteeKind: 'team',
        granteeId: teamB.id,
      }, ownerA.accessToken)
      a.equal(revokeTeamRes.status, 200, JSON.stringify(revokeTeamRes.body))
      a.equal(revokeTeamRes.body.revision, 5)
      a.equal(revokeTeamRes.body.grants.length, 1)

      a.equal((await call('project-management-server', { action: 'project.access.resolve', projectId: privateProjectId }, memberB.accessToken)).status, 403)
      a.equal((await call('project-management-server', { action: 'project.get', projectId: privateProjectId }, memberB.accessToken)).status, 403)
      const memberBListAfterRevoke = await call('project-management-server', { action: 'project.list' }, memberB.accessToken)
      a.equal(memberBListAfterRevoke.body.projects.some((item: any) => item.project.projectId === privateProjectId), false)

      const revokeUserRes = await call('project-management-server', {
        action: 'project.grants.revoke',
        projectId: privateProjectId,
        expectedRevision: 5,
        operationId: randomUUID(),
        granteeKind: 'user',
        granteeId: directUser.userId,
      }, ownerA.accessToken)
      a.equal(revokeUserRes.status, 200)
      a.equal((await call('project-management-server', { action: 'project.access.resolve', projectId: privateProjectId }, directUser.accessToken)).status, 403)
      a.equal((await call('project-management-server', { action: 'project.get', projectId: privateProjectId }, directUser.accessToken)).status, 403)

      a.equal((await call('project-management-server', {
        action: 'project.roles.create',
        projectId: publicProjectId,
        expectedRevision: 0,
        operationId: randomUUID(),
        roleId: 'pub-env',
        name: 'Public Env',
        description: '',
        capabilities: ['env.manage'],
      }, ownerA.accessToken)).status, 200)
      a.equal((await call('project-management-server', {
        action: 'project.grants.upsert',
        projectId: publicProjectId,
        expectedRevision: 1,
        operationId: randomUUID(),
        granteeKind: 'team',
        granteeId: teamB.id,
        roleIds: ['pub-env'],
      }, ownerA.accessToken)).status, 200)

      const publicGranted = await call('project-management-server', { action: 'project.access.resolve', projectId: publicProjectId }, memberB.accessToken)
      a.equal(publicGranted.status, 200)
      a.equal(publicGranted.body.access, 'member')
      a.equal(publicGranted.body.capabilities.includes('env.manage'), true)

      a.equal((await call('project-management-server', {
        action: 'project.grants.revoke',
        projectId: publicProjectId,
        expectedRevision: 2,
        operationId: randomUUID(),
        granteeKind: 'team',
        granteeId: teamB.id,
      }, ownerA.accessToken)).status, 200)

      const publicAfterRevoke = await call('project-management-server', { action: 'project.access.resolve', projectId: publicProjectId }, memberB.accessToken)
      a.equal(publicAfterRevoke.status, 200)
      a.equal(publicAfterRevoke.body.access, 'public')
      a.deepEqual(publicAfterRevoke.body.capabilities, [])
      a.equal(publicAfterRevoke.body.permissions.contribute, false)
      a.equal(publicAfterRevoke.body.permissions.manage, false)
      const publicGetAfterRevoke = await call('project-management-server', { action: 'project.get', projectId: publicProjectId }, memberB.accessToken)
      a.equal(publicGetAfterRevoke.status, 200)
      a.equal(publicGetAfterRevoke.body.access, 'public')
      a.equal(publicGetAfterRevoke.body.permissions.write, false)

      const ephemeralTeam = (await call('team-groups-server', { action: 'create', name: 'Ephemeral Partner Team' }, ownerB.accessToken)).body
      a.equal((await call('project-management-server', {
        action: 'project.grants.upsert',
        projectId: privateProjectId,
        expectedRevision: 6,
        operationId: randomUUID(),
        granteeKind: 'team',
        granteeId: ephemeralTeam.id,
        roleIds: ['env-admin'],
      }, ownerA.accessToken)).status, 200)

      a.equal((await call('team-groups-server', {
        action: 'delete',
        groupId: ephemeralTeam.id,
      }, ownerB.accessToken)).status, 200)

      const ownerGetAfterTeamDelete = await call('project-management-server', { action: 'project.get', projectId: privateProjectId }, ownerA.accessToken)
      a.equal(ownerGetAfterTeamDelete.status, 200, JSON.stringify(ownerGetAfterTeamDelete.body))
      const ownerAccessAfterTeamDelete = await call('project-management-server', { action: 'project.access.resolve', projectId: privateProjectId }, ownerA.accessToken)
      a.equal(ownerAccessAfterTeamDelete.status, 200, JSON.stringify(ownerAccessAfterTeamDelete.body))
      a.equal(ownerAccessAfterTeamDelete.body.access, 'member')
      const ownerSearchAfterTeamDelete = await call('project-management-server', { action: 'project.members.search', projectId: privateProjectId, limit: 20 }, ownerA.accessToken)
      a.equal(ownerSearchAfterTeamDelete.status, 200, JSON.stringify(ownerSearchAfterTeamDelete.body))
      const revokeDeletedTeamGrant = await call('project-management-server', {
        action: 'project.grants.revoke',
        projectId: privateProjectId,
        expectedRevision: 7,
        operationId: randomUUID(),
        granteeKind: 'team',
        granteeId: ephemeralTeam.id,
      }, ownerA.accessToken)
      a.equal(revokeDeletedTeamGrant.status, 200, JSON.stringify(revokeDeletedTeamGrant.body))
      a.equal(revokeDeletedTeamGrant.body.grants.length, 0)

      const nonexistentUserGrant = await call('project-management-server', {
        action: 'project.grants.upsert',
        projectId: privateProjectId,
        expectedRevision: 8,
        operationId: randomUUID(),
        granteeKind: 'user',
        granteeId: randomUUID(),
        roleIds: ['env-admin'],
      }, ownerA.accessToken)
      a.equal(nonexistentUserGrant.status, 404, JSON.stringify(nonexistentUserGrant.body))
    })
  } finally {
    await host?.close()
    await receiver.close()
    await migrationPool.end()
    await root.query(`DROP DATABASE IF EXISTS "${dbName}" WITH (FORCE)`)
    await root.query(`DROP DATABASE IF EXISTS "${migrationDbName}" WITH (FORCE)`)
    await root.end()
    await rm(directory, { recursive: true, force: true })
  }
})

caseTest('collectDeclaredRoleCapabilities isolates malformed extensions and rejects duplicate cross-extension capability IDs', {
  category: 'unit',
  reason: 'Verifies malformed roleCapabilities metadata does not crash unrelated projects and conflicting duplicate extension capability IDs cannot hijack ownership.',
}, () => {
  const extensions = createExtensionRegistry(() => ({
    contractVersion: 1,
    revision: 1,
    entries: [
      {
        componentId: 'broken-ext',
        version: '1.0.0',
        point: ROLE_CAPABILITY_EXTENSION_POINT,
        pointVersion: ROLE_CAPABILITY_EXTENSION_VERSION,
        active: true,
        metadata: {
          roleCapabilities: [
            { id: 'INVALID', domain: 'x', title: 'Bad' },
            { id: 'broken.valid', domain: 'broken', title: 'Valid From Broken Ext' },
            { id: 'project.manage', domain: 'broken', title: 'Hijack Builtin', defaultMember: true },
          ],
        },
      },
      {
        componentId: 'ext-one',
        version: '1.0.0',
        point: ROLE_CAPABILITY_EXTENSION_POINT,
        pointVersion: ROLE_CAPABILITY_EXTENSION_VERSION,
        active: true,
        metadata: {
          roleCapabilities: [
            { id: 'dup.cap', domain: 'one', title: 'One' },
            { id: 'extone.unique', domain: 'one', title: 'Unique' },
          ],
        },
      },
      {
        componentId: 'ext-two',
        version: '1.0.0',
        point: ROLE_CAPABILITY_EXTENSION_POINT,
        pointVersion: ROLE_CAPABILITY_EXTENSION_VERSION,
        active: true,
        metadata: {
          roleCapabilities: [
            { id: 'dup.cap', domain: 'two', title: 'Two', defaultMember: true },
          ],
        },
      },
    ],
  }))
  const collected = collectDeclaredRoleCapabilities(extensions)
  checkpoint.equal(collected.allCapabilities.includes('broken.valid'), true)
  checkpoint.equal(collected.allCapabilities.includes('extone.unique'), true)
  checkpoint.equal(collected.allCapabilities.includes('dup.cap'), false)
  checkpoint.equal(collected.defaultMemberCapabilities.includes('project.manage'), false)
})

caseTest('projectMembersPage handles deleted granted users without 500 while rejecting missing team members', {
  category: 'unit',
  reason: 'Verifies deleted granteeKind=user entries do not crash project.members.search while missing team directory accounts still fail strictly.',
}, async () => {
  const project = {
    projectId: 'proj-resilient',
    teamId: 'team-owner',
    ownerTeamId: 'team-owner',
    name: 'Resilient',
    description: '',
    businessOwnerId: 'owner-1',
    visibility: 'team' as const,
    revision: 1,
    repositories: [],
    resources: [],
    createdAt: '2026-12-25T00:00:00.000Z',
    updatedAt: '2026-12-25T00:00:00.000Z',
  }
  const peer = async (componentId: string, input: any) => {
    if (componentId === 'team-groups-server' && input.action === 'members.directory') {
      return {
        groupId: 'team-owner',
        revision: 3,
        members: [{ userId: 'owner-1', role: 'owner' }],
      }
    }
    if (componentId === 'account-access-server' && input.action === 'lookup-employees') {
      return (input.userIds as string[])
        .filter(id => id === 'owner-1')
        .map(id => ({ id, username: 'owner-one', displayName: 'Owner One' }))
    }
    throw new Error(`unexpected peer call: ${componentId}`)
  }
  const page = await projectMembersPage(
    { action: 'project.members.search', projectId: project.projectId, limit: 20 },
    project,
    'owner-1',
    peer,
    { isMember: true, isOwnerTeamMember: true, membershipRevision: 3, grantedRoleIds: [], memberTeamIds: ['team-owner'] },
    [{
      grantId: 'grant-stale-user',
      projectId: project.projectId,
      granteeKind: 'user',
      granteeId: 'deleted-user-99',
      roleIds: [],
      grantedBy: 'owner-1',
      createdAt: '2026-12-25T00:00:00.000Z',
      updatedAt: '2026-12-25T00:00:00.000Z',
    }],
  )
  checkpoint.deepEqual(page.members.map(m => m.userId), ['owner-1'])

  const brokenPeer = async (componentId: string, input: any) => {
    if (componentId === 'team-groups-server' && input.action === 'members.directory') {
      return {
        groupId: 'team-owner',
        revision: 3,
        members: [{ userId: 'owner-1', role: 'owner' }, { userId: 'team-member-missing', role: 'member' }],
      }
    }
    if (componentId === 'account-access-server' && input.action === 'lookup-employees') {
      return [{ id: 'owner-1', username: 'owner-one' }]
    }
    throw new Error(`unexpected peer call: ${componentId}`)
  }
  await checkpoint.rejects(
    projectMembersPage(
      { action: 'project.members.search', projectId: project.projectId, limit: 20 },
      project,
      'owner-1',
      brokenPeer,
    ),
    /invalid project member account directory response/,
  )
})

caseTest('cross-team space_grants work cleanly across workbenchProjects, TeamConnectionAccess, and requirement-intake legacyReport', {
  category: 'unit',
  reason: 'Verifies P1-8 cross-team space_grants compatibility without teamId equality crashes in workbench-data, enterprise-connections team-access, and requirement-intake legacyReport.',
}, async () => {
  const originalFetch = globalThis.fetch
  const crossProject = {
    projectId: 'proj-cross-1',
    teamId: 'team-owner',
    ownerTeamId: 'team-owner',
    name: 'Cross Team Project',
    description: 'Shared via space_grants',
    businessOwnerId: 'owner-a',
    visibility: 'team',
    revision: 1,
    repositories: [],
    resources: [],
    createdAt: '2026-12-25T00:00:00.000Z',
    updatedAt: '2026-12-25T00:00:00.000Z',
  }
  const mockContext = {
    signal: new AbortController().signal,
    regionInput: { requestIdentity: { contractVersion: 1, subject: 'member-b', serviceBindingId: 'sha256:' + 'a'.repeat(64) } },
    observation: {
      tracedJson: async (_name: string, _url: string, options: { body?: string }) => {
        const body = JSON.parse(String(options.body ?? '{}')) as { action?: string }
        if (body.action === 'project.list') {
          return {
            response: { ok: true, status: 200 },
            value: {
              result: {
                contractVersion: 1,
                projects: [{ contractVersion: 1, subject: 'member-b', access: 'member', project: crossProject, permissions: { read: true, write: false } }],
              },
            },
          }
        }
        throw new Error(`unexpected call: ${body.action}`)
      },
    },
  } as unknown as UiMountContext
  const listed = await workbenchProjects(mockContext, 'team-partner', mockContext.signal)
  checkpoint.deepEqual(listed.map(p => p.projectId), ['proj-cross-1'])
  globalThis.fetch = originalFetch

  const teamAccess = new TeamConnectionAccess(
    async (componentId, raw) => {
      const input = raw as Record<string, unknown>
      if (componentId === 'project-management-server' && input.action === 'project.list' && input.teamId === 'team-partner') {
        return {
          contractVersion: 1,
          projects: [{ contractVersion: 1, subject: 'member-b', access: 'member', project: crossProject, permissions: { read: true, write: true } }],
        }
      }
      if (componentId === 'project-management-server' && input.action === 'project.get') {
        if (input.projectId === 'proj-cross-1') {
          return { contractVersion: 1, subject: 'member-b', access: 'member', project: crossProject, permissions: { read: true, write: true } }
        }
        return {
          contractVersion: 1,
          subject: 'member-b',
          access: 'member',
          project: { ...crossProject, projectId: 'proj-ungranted' },
          permissions: { read: true, write: true },
        }
      }
      throw new Error(`unexpected peer: ${componentId}`)
    },
    { subject: 'member-b' },
    'team-partner',
  )
  const partnerProjects = await teamAccess.projects()
  checkpoint.deepEqual(partnerProjects, [{ projectId: 'proj-cross-1', name: 'Cross Team Project', canManage: true }])
  const grantedProj = await teamAccess.project('proj-cross-1', true)
  checkpoint.equal(grantedProj.project.projectId, 'proj-cross-1')
  await checkpoint.rejects(
    teamAccess.project('proj-ungranted', false),
    (error: { status?: number; message?: string }) => error.status === 403 && error.message === 'connection-project-access-denied',
  )
})

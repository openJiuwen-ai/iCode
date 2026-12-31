// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { generateKeyPairSync, randomBytes, randomUUID } from 'node:crypto'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Pool } from 'pg'
import { caseTest, checkpoint, flowTest, type Assertions } from '../../../../engineering/testing/flow-test.js'
import { bindObservedOperation, observedOperation } from '../../../../engineering/testing/observed-operation-flow.js'
import { telemetryReceiver } from '../../../../engineering/testing/telemetry-receiver.js'
import { configureGroupAdministrators, testPgOptions } from '../../../../engineering/testing/service-pg.js'
import { traceHeaders } from '../../../../observability/telemetry/src/telemetry.js'
import { createBusinessHost } from '../../../../framework/service/business-host/src/runtime/server.js'
import { sha256, signRelease } from '../../../../engineering/release/src/releases.js'
import { packAccountService } from '../../../foundation/account-access/src/service/pack.js'
import { packTeamGroupsService } from '../../../foundation/team-groups/src/service/pack.js'
import { packProjectManagementService } from '../../../foundation/project-management/src/service/pack.js'
import { packCollaborationWorkflowService } from '../../../domain/collaboration-workflow/src/service/pack.js'
import { packTeamCollaborationService } from '../../../domain/team-collaboration/src/service/pack.js'
import { hasProjectCapability, isProjectCapabilityKey, type ProjectRepository } from '@icode-teams/plugin-sdk/foundation/workspace'
import { defaultMemberCapabilities, projectCapabilities } from '../../../foundation/project-management/src/shared/built-in-capabilities.js'
import { projectCliInput } from '../../../foundation/project-management/src/client/cli.js'
import { command as validateProjectCommand } from '../../../foundation/project-management/src/shared/validation.js'
import { liveAccess, type LiveProject } from '../../../foundation/project-management/src/client/ui/project-live-client.js'
import { projectAccess } from '../../../domain/team-collaboration/src/service/task-kernel-common.js'
import { launchTestBrowser, selectAntdOption } from '../../../../engineering/testing/browser.js'
import { build } from 'esbuild'

caseTest('project roles CLI commands parse into strict ProjectCommand payloads', {
  category: 'unit',
  reason: 'Pure CLI argument mapping for project.roles.* commands; full server enforcement is verified in the packaged PG integration flow.',
}, async () => {
  checkpoint.deepEqual(
    projectCliInput({ action: 'project.roles.get', values: { project: 'proj-1' } }),
    { action: 'project.roles.get', projectId: 'proj-1' },
  )
  checkpoint.deepEqual(
    projectCliInput({
      action: 'project.roles.create',
      values: {
        project: 'proj-1',
        role: 'env-admin',
        name: '环境管理员',
        capabilities: '["env.manage","env.use"]',
        'expected-revision': 0,
        'operation-id': 'op-1',
      },
    }),
    {
      action: 'project.roles.create',
      projectId: 'proj-1',
      roleId: 'env-admin',
      name: '环境管理员',
      description: '',
      capabilities: ['env.use', 'env.manage'],
      expectedRevision: 0,
      operationId: 'op-1',
    },
  )
  checkpoint.deepEqual(
    projectCliInput({
      action: 'project.roles.assign',
      values: {
        project: 'proj-1',
        user: 'alice',
        'role-ids': '["qa","env-admin"]',
        'expected-revision': 2,
        'operation-id': 'op-2',
      },
    }),
    {
      action: 'project.roles.assign',
      projectId: 'proj-1',
      userId: 'alice',
      roleIds: ['env-admin', 'qa'],
      expectedRevision: 2,
      operationId: 'op-2',
    },
  )
  checkpoint.deepEqual(
    projectCliInput({
      action: 'project.roles.import',
      values: {
        project: 'proj-2',
        'source-project': 'proj-1',
        'expected-revision': 0,
        'operation-id': 'op-3',
      },
    }),
    {
      action: 'project.roles.import',
      projectId: 'proj-2',
      sourceProjectId: 'proj-1',
      expectedRevision: 0,
      operationId: 'op-3',
    },
  )
})

caseTest('consumers accept forward-compatible capability keys while still rejecting malformed or public capabilities', {
  category: 'unit',
  reason: 'Controlled transport inputs verify cross-version capability key forward compatibility on service/UI consumers and strict write-side enum rejection without requiring mixed-version deployed hosts.',
}, async () => {
  const futureCap = 'quality.baseline.manage'
  checkpoint.equal(isProjectCapabilityKey(futureCap), true)
  checkpoint.equal(isProjectCapabilityKey('env.manage'), true)
  for (const invalid of ['', 'nodot', 'UPPER.case', 'has space.cap', 'a.', '.a', `${'a'.repeat(33)}.${'b'.repeat(32)}`, null, 123]) {
    checkpoint.equal(isProjectCapabilityKey(invalid), false, `expected invalid capability key: ${String(invalid)}`)
  }

  checkpoint.throws(() => validateProjectCommand({
    action: 'project.roles.create',
    operationId: 'op-future-reject',
    projectId: 'proj-1',
    expectedRevision: 0,
    roleId: 'qa-future',
    name: 'Future QA',
    description: '',
    capabilities: [futureCap],
  }), /invalid project capabilities/)

  const baseAccess = {
    contractVersion: 1 as const,
    subject: 'alice',
    projectId: 'proj-1',
    projectRevision: 2,
    teamId: 'team-1',
    membershipRevision: 5,
    businessOwnerId: 'owner-1',
    visibility: 'public' as const,
    access: 'member' as const,
    rolesRevision: 3,
    roleIds: ['member', 'qa-future'],
    capabilities: [...defaultMemberCapabilities, 'task.manage', futureCap],
    permissions: { read: true as const, contribute: true, manage: false, loadContext: true },
  }

  const resolvedTaskAccess = await projectAccess(async () => baseAccess, 'alice', 'proj-1')
  checkpoint.equal(hasProjectCapability(resolvedTaskAccess, 'task.manage'), true)
  checkpoint.equal(hasProjectCapability(resolvedTaskAccess, 'env.prod'), false)

  for (const badCaps of [['task.use', 'BAD KEY'], ['task.use', ''], ['task.use', 42]]) {
    await checkpoint.rejects(
      projectAccess(async () => ({ ...baseAccess, capabilities: badCaps }), 'alice', 'proj-1'),
      (error: any) => error.status === 503 && error.code === 'dependency-unavailable',
    )
  }
  await checkpoint.rejects(
    projectAccess(async () => ({
      ...baseAccess,
      access: 'public',
      membershipRevision: 0,
      roleIds: [],
      capabilities: [futureCap],
      permissions: { read: true, contribute: false, manage: false, loadContext: false },
    }), 'alice', 'proj-1'),
    (error: any) => error.status === 503 && error.code === 'dependency-unavailable',
  )

  const projectView = {
    contractVersion: 1,
    subject: 'alice',
    project: {
      projectId: 'proj-1',
      teamId: 'team-1',
      revision: 2,
      name: 'Demo',
      description: '',
      businessOwnerId: 'owner-1',
      visibility: 'public',
      repositories: [],
      resources: [],
      createdAt: '2026-12-01T00:00:00.000Z',
      updatedAt: '2026-12-01T00:00:00.000Z',
    },
    permissions: { read: true, write: false },
  } as LiveProject

  const resolvedUiAccess = liveAccess(baseAccess, projectView)
  checkpoint.equal(resolvedUiAccess.capabilities.includes(futureCap as any), true)
  checkpoint.throws(() => liveAccess({ ...baseAccess, capabilities: ['env.use', 'INVALID KEY'] }, projectView), /项目授权响应/)
  checkpoint.throws(() => liveAccess({
    ...baseAccess,
    access: 'public',
    membershipRevision: 0,
    roleIds: [],
    capabilities: [futureCap],
    permissions: { read: true, contribute: false, manage: false, loadContext: false },
  }, projectView), /公开项目授权包含私有能力/)
})

caseTest('ProjectRolesPanel locks roles with unrecognized capabilities to prevent silent stripping while keeping known roles editable', {
  category: 'unit',
  reason: 'Chromium mounts the production ProjectRolesPanel against a controlled newer-server payload containing an unrecognized capability key to verify read-only locking and effective-capability display.',
  timeout: 45000,
}, async t => {
  const directory = await mkdtemp(join(tmpdir(), 'icode-roles-panel-compat-'))
  const bundlePath = join(directory, 'panel.js')
  const browser = await launchTestBrowser()
  t.after(async () => {
    await browser.close()
    await rm(directory, { recursive: true, force: true })
  })
  await build({
    stdin: {
      contents: `
        import { createRoot } from 'react-dom/client';
        import { ConfigProvider, theme } from 'antd';
        import { uiCss } from './framework/client/ui/src/styles.ts';
        import { ProjectRolesPanel } from './business/foundation/project-management/src/client/ui/project-roles-panel.tsx';
        const style = document.createElement('style');
        style.textContent = uiCss;
        document.head.append(style);
        const context = {
          regionInput: {
            requestIdentity: { contractVersion: 1, subject: 'owner-1', serviceBindingId: 'sha256:${'a'.repeat(64)}' },
          },
          signal: new AbortController().signal,
          appearance: { mode: () => 'light', subscribe: () => () => {} },
          setDirty: () => {},
          observation: {
            tracedJson: async (_name, url, init) => {
              const response = await fetch(url, init);
              return { response, value: await response.json() };
            },
            tracedFetch: (_name, url, init) => fetch(url, init),
          },
        };
        const roster = [
          { id: 'owner-1', name: 'Owner' },
          { id: 'alice', name: 'Alice' },
        ];
        createRoot(document.getElementById('app')).render(
          <ConfigProvider theme={{ algorithm: theme.defaultAlgorithm, ...(globalThis.matchMedia?.('(prefers-reduced-motion: reduce)')?.matches ? { token: { motion: false } } : {}) }}>
            <ProjectRolesPanel context={context} projectId="proj-1" teamId="team-1" roster={roster} peerProjects={[]} />
          </ConfigProvider>
        );
      `,
      resolveDir: process.cwd(),
      loader: 'tsx',
    },
    bundle: true,
    format: 'iife',
    platform: 'browser',
    jsx: 'automatic',
    outfile: bundlePath,
    logLevel: 'silent',
  })

  const page = await browser.newPage({ viewport: { width: 1280, height: 900 } })
  page.setDefaultTimeout(8000)
  const pageErrors: string[] = []
  const mutationCalls: unknown[] = []
  page.on('pageerror', error => pageErrors.push(error.message))
  await page.route('http://127.0.0.1:43289/**', async route => {
    if (route.request().method() !== 'POST') {
      await route.fulfill({ contentType: 'text/html', body: '<div id="app"></div><script src="/panel.js"></script>' })
      return
    }
    const payload = route.request().postDataJSON()
    if (payload.action === 'project.roles.get') {
      await route.fulfill({
        json: {
          result: {
            contractVersion: 1,
            projectId: 'proj-1',
            teamId: 'team-1',
            businessOwnerId: 'owner-1',
            revision: 3,
            defaultMemberCapabilities: [...defaultMemberCapabilities],
            roles: [
              {
                roleId: 'future-role',
                name: '未来域管理员',
                description: '含新版服务端能力',
                capabilities: ['env.manage', 'quality.baseline.manage'],
                createdAt: '2026-12-01T00:00:00.000Z',
                updatedAt: '2026-12-01T00:00:00.000Z',
              },
              {
                roleId: 'known-role',
                name: '环境管理员',
                description: '仅含当前版本已知能力',
                capabilities: ['env.manage'],
                createdAt: '2026-12-01T00:00:00.000Z',
                updatedAt: '2026-12-01T00:00:00.000Z',
              },
            ],
            assignments: [
              { userId: 'alice', roleIds: ['future-role'], updatedAt: '2026-12-01T00:00:00.000Z' },
            ],
            actorCapabilities: [...projectCapabilities, 'quality.baseline.manage'],
            canManageRoles: true,
          },
        },
      })
      return
    }
    mutationCalls.push(payload)
    await route.fulfill({ status: 500, json: { error: 'unexpected mutation' } })
  })
  await page.route('http://127.0.0.1:43289/panel.js', async route =>
    route.fulfill({ contentType: 'application/javascript', body: await readFile(bundlePath) }),
  )

  await page.goto('http://127.0.0.1:43289/')
  await page.getByRole('button', { name: /未来域管理员/ }).waitFor().catch(async cause => {
    throw new Error(`${cause}\npageErrors=${JSON.stringify(pageErrors)}\nbody=${await page.locator('body').innerText()}`)
  })
  await page.getByRole('button', { name: /未来域管理员/ }).click()
  await page.getByText('需更新客户端', { exact: true }).waitFor()
  await page.getByText('未识别能力', { exact: true }).waitFor()
  await page.getByText('quality.baseline.manage', { exact: true }).waitFor()

  checkpoint.equal(await page.getByRole('button', { name: '重命名' }).count(), 0)
  checkpoint.equal(await page.getByRole('button', { name: '删除' }).count(), 0)
  checkpoint.equal(await page.getByRole('button', { name: '添加成员' }).count(), 0)
  checkpoint.equal(await page.getByRole('button', { name: '移除' }).count(), 0)
  checkpoint.equal(await page.getByRole('checkbox', { name: /管理环境与资源/ }).isDisabled(), true)
  checkpoint.equal(await page.getByRole('checkbox', { name: /quality\.baseline\.manage/ }).isDisabled(), true)

  await page.getByRole('button', { name: /环境管理员/ }).click()
  await page.getByRole('button', { name: '重命名' }).waitFor()
  checkpoint.equal(await page.getByText('需更新客户端', { exact: true }).count(), 0)
  checkpoint.equal(await page.getByRole('checkbox', { name: /管理环境与资源/ }).isDisabled(), false)

  const inspectSection = page.getByRole('region', { name: '成员生效能力查询' })
  await selectAntdOption(page, inspectSection.getByRole('combobox'), 'Alice')
  await inspectSection.getByText('quality.baseline.manage', { exact: true }).waitFor()
  await inspectSection.getByText('管理环境与资源', { exact: true }).waitFor()

  checkpoint.deepEqual(mutationCalls, [])
  checkpoint.deepEqual(pageErrors, [])
})

flowTest('project Role x Capability matrix enforces anti-escalation, team revocation, import isolation and cross-plugin capabilities', {
  category: 'business',
  timeout: 120000,
}, async flow => {
  const managementToken = randomUUID(), serviceToken = randomUUID()
  const directory = await mkdtemp(join(tmpdir(), 'icode-project-roles-'))
  const receiver = await telemetryReceiver()
  const root = new Pool({ connectionString: testPgOptions().url })
  const dbName = `project_roles_${randomBytes(6).toString('hex')}`
  const dbUrl = new URL(testPgOptions().url)
  dbUrl.pathname = `/${dbName}`
  const signing = generateKeyPairSync('ed25519', {
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  })
  await root.query(`CREATE DATABASE "${dbName}"`)
  let host: Awaited<ReturnType<typeof createBusinessHost>> | undefined

  try {
    const parentOperations = [
      { name: 'service.http.request', componentId: 'teams-business-host' },
      { name: 'business.request', componentId: 'project-management-server' },
      { name: 'service.business.call', componentId: 'project-management-server' },
    ]
    const observed = bindObservedOperation(flow, () => receiver.records, {
      name: 'projects.project.roles.create',
      componentId: 'project-management-server',
      terminal: 'ok',
      parentOperations,
      checkpoints: {
        verified: { event: 'project.roles.updated', attributes: { action: 'project.roles.create' } },
      },
    })

    await observed.checkpoint('verified', async (a: Assertions) => {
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
        ['collaboration-workflow-server', '1.0.26', packCollaborationWorkflowService],
        ['team-collaboration-server', '1.0.0', packTeamCollaborationService],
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
      const owner = await register('roles-owner')
      const delegate = await register('roles-delegate')
      const prodOp = await register('roles-prod')
      const member = await register('roles-member')
      const outsider = await register('roles-outsider')

      await configureGroupAdministrators(host.url, managementToken, [owner.userId, outsider.userId])
      const teamA = (await call('team-groups-server', { action: 'create', name: 'Team A' }, owner.accessToken)).body
      const teamB = (await call('team-groups-server', { action: 'create', name: 'Team B' }, outsider.accessToken)).body
      for (const u of [delegate, prodOp, member]) {
        a.equal((await call('team-groups-server', { action: 'add-member', groupId: teamA.id, userId: u.userId }, owner.accessToken)).status, 200)
      }

      const projectA = randomUUID()
      const projectB = randomUUID()
      const projectOtherTeam = randomUUID()
      const baseDef = (name: string, businessOwnerId: string, visibility: 'team' | 'public' = 'team') => ({
        name, description: 'Initial', businessOwnerId, visibility, repositories: [], resources: [],
      })
      a.equal((await call('project-management-server', { action: 'project.create', projectId: projectA, teamId: teamA.id, operationId: randomUUID(), definition: baseDef('Project A', owner.userId, 'public') }, owner.accessToken)).status, 200)
      a.equal((await call('project-management-server', { action: 'project.create', projectId: projectB, teamId: teamA.id, operationId: randomUUID(), definition: baseDef('Project B', owner.userId) }, owner.accessToken)).status, 200)
      a.equal((await call('project-management-server', { action: 'project.create', projectId: projectOtherTeam, teamId: teamB.id, operationId: randomUUID(), definition: baseDef('Other Team Project', outsider.userId) }, outsider.accessToken)).status, 200)

      const ownerAccess = (await call('project-management-server', { action: 'project.access.resolve', projectId: projectA }, owner.accessToken)).body
      a.deepEqual(ownerAccess.roleIds, ['owner'])
      a.deepEqual(ownerAccess.capabilities, [...projectCapabilities])
      a.equal(ownerAccess.permissions.manage, true)

      const memberAccess0 = (await call('project-management-server', { action: 'project.access.resolve', projectId: projectA }, member.accessToken)).body
      a.deepEqual(memberAccess0.roleIds, ['member'])
      a.deepEqual(memberAccess0.capabilities, [...defaultMemberCapabilities])
      a.equal(memberAccess0.permissions.manage, false)

      const viewerAccess = (await call('project-management-server', { action: 'project.access.resolve', projectId: projectA }, outsider.accessToken)).body
      a.equal(viewerAccess.access, 'public')
      a.equal(viewerAccess.rolesRevision, 0)
      a.deepEqual(viewerAccess.roleIds, [])
      a.deepEqual(viewerAccess.capabilities, [])
      a.equal(viewerAccess.permissions.contribute, false)
      a.equal((await call('project-management-server', { action: 'project.roles.get', projectId: projectA }, outsider.accessToken)).status, 403)

      a.equal((await call('project-management-server', {
        action: 'project.roles.create', projectId: projectA, expectedRevision: 0, operationId: randomUUID(),
        roleId: 'owner', name: 'Fake Owner', description: '', capabilities: ['env.manage'],
      }, owner.accessToken)).status, 400)

      const createOp = randomUUID()
      const createEnvAdmin = {
        action: 'project.roles.create', projectId: projectA, expectedRevision: 0, operationId: createOp,
        roleId: 'env-admin', name: '环境管理员', description: '管理非生产环境与资源', capabilities: ['env.manage'],
      }
      const r1 = await observed.run(() => call('project-management-server', createEnvAdmin, owner.accessToken))
      a.equal(r1.status, 200, JSON.stringify(r1.body))
      a.equal(r1.body.revision, 1)

      const r1Replay = await call('project-management-server', createEnvAdmin, owner.accessToken)
      a.equal(r1Replay.status, 200)
      a.equal(r1Replay.body.revision, 1)
      a.equal((await call('project-management-server', { ...createEnvAdmin, name: '不同名' }, owner.accessToken)).status, 409)

      a.equal((await call('project-management-server', {
        action: 'project.roles.create', projectId: projectA, expectedRevision: 0, operationId: randomUUID(),
        roleId: 'qa-lead', name: '测试负责人', description: '', capabilities: ['testcase.manage'],
      }, owner.accessToken)).status, 409)
      a.equal((await call('project-management-server', {
        action: 'project.roles.create', projectId: projectA, expectedRevision: 1, operationId: randomUUID(),
        roleId: 'dup-name', name: '环境管理员', description: '', capabilities: ['testcase.manage'],
      }, owner.accessToken)).status, 409)

      a.equal((await call('project-management-server', {
        action: 'project.roles.create', projectId: projectA, expectedRevision: 1, operationId: randomUUID(),
        roleId: 'qa-lead', name: '测试负责人', description: '', capabilities: ['testcase.manage'],
      }, owner.accessToken)).status, 200)
      a.equal((await call('project-management-server', {
        action: 'project.roles.create', projectId: projectA, expectedRevision: 2, operationId: randomUUID(),
        roleId: 'prod-operator', name: '生产运维', description: '', capabilities: ['env.manage', 'env.prod'],
      }, owner.accessToken)).status, 200)
      a.equal((await call('project-management-server', {
        action: 'project.roles.create', projectId: projectA, expectedRevision: 3, operationId: randomUUID(),
        roleId: 'project-delegate', name: '项目管理员', description: '', capabilities: ['project.manage', 'env.manage', 'workflow.manage', 'task.manage'],
      }, owner.accessToken)).status, 200)

      a.equal((await call('project-management-server', {
        action: 'project.roles.assign', projectId: projectA, expectedRevision: 4, operationId: randomUUID(),
        userId: outsider.userId, roleIds: ['env-admin'],
      }, owner.accessToken)).status, 400)

      a.equal((await call('project-management-server', {
        action: 'project.roles.assign', projectId: projectA, expectedRevision: 4, operationId: randomUUID(),
        userId: member.userId, roleIds: ['env-admin', 'qa-lead'],
      }, owner.accessToken)).status, 200)
      const memberUnion = (await call('project-management-server', { action: 'project.access.resolve', projectId: projectA }, member.accessToken)).body
      a.deepEqual(memberUnion.roleIds, ['member', 'env-admin', 'qa-lead'])
      a.deepEqual(memberUnion.capabilities, ['env.use', 'env.manage', 'testcase.use', 'testcase.manage', 'task.use'])

      a.equal((await call('project-management-server', {
        action: 'project.roles.assign', projectId: projectA, expectedRevision: 5, operationId: randomUUID(),
        userId: delegate.userId, roleIds: ['project-delegate'],
      }, owner.accessToken)).status, 200)
      a.equal((await call('project-management-server', {
        action: 'project.roles.assign', projectId: projectA, expectedRevision: 6, operationId: randomUUID(),
        userId: prodOp.userId, roleIds: ['prod-operator'],
      }, owner.accessToken)).status, 200)

      const delegateGet = (await call('project-management-server', { action: 'project.get', projectId: projectA }, delegate.accessToken)).body
      a.equal(delegateGet.permissions.write, true)
      a.equal((await call('project-management-server', {
        action: 'project.update', projectId: projectA, expectedRevision: 1, operationId: randomUUID(),
        definition: { ...baseDef('Project A', owner.userId, 'public'), description: 'Updated by delegate' },
      }, delegate.accessToken)).status, 200)
      a.equal((await call('project-management-server', {
        action: 'project.update', projectId: projectA, expectedRevision: 2, operationId: randomUUID(),
        definition: { ...baseDef('Project A', delegate.userId, 'public'), description: 'Attempted takeover' },
      }, delegate.accessToken)).status, 403)

      const customOverview = {
        cards: [
          { id: 'task-summary', enabled: true },
          { id: 'my-work', enabled: true },
          { id: 'environments', enabled: false },
        ],
        checklistDismissed: true,
      }
      const ownerOverviewSave = await call('project-management-server', {
        action: 'project.update', projectId: projectA, expectedRevision: 2, operationId: randomUUID(),
        definition: { ...baseDef('Project A', owner.userId, 'public'), description: 'Updated by delegate', overviewConfig: customOverview },
      }, owner.accessToken)
      a.equal(ownerOverviewSave.status, 200)
      a.deepEqual(ownerOverviewSave.body.project.overviewConfig, customOverview)
      a.equal((await call('project-management-server', {
        action: 'project.update', projectId: projectA, expectedRevision: 3, operationId: randomUUID(),
        definition: { ...baseDef('Project A', owner.userId, 'public'), description: 'Delegate overview edit', overviewConfig: { cards: [{ id: 'task-summary', enabled: false }] } },
      }, delegate.accessToken)).status, 403)
      a.equal((await call('project-management-server', {
        action: 'project.update', projectId: projectA, expectedRevision: 3, operationId: randomUUID(),
        definition: { ...baseDef('Project A', owner.userId, 'public'), description: 'Delegate omitted overview' },
      }, delegate.accessToken)).status, 403)
      const delegatePreserve = await call('project-management-server', {
        action: 'project.update', projectId: projectA, expectedRevision: 3, operationId: randomUUID(),
        definition: { ...baseDef('Project A', owner.userId, 'public'), description: 'Delegate preserved overview', overviewConfig: customOverview },
      }, delegate.accessToken)
      a.equal(delegatePreserve.status, 200)
      a.deepEqual(delegatePreserve.body.project.overviewConfig, customOverview)

      a.equal((await call('project-management-server', {
        action: 'project.roles.create', projectId: projectA, expectedRevision: 7, operationId: randomUUID(),
        roleId: 'escalated', name: '越权角色', description: '', capabilities: ['env.prod'],
      }, delegate.accessToken)).status, 403)
      a.equal((await call('project-management-server', {
        action: 'project.roles.update', projectId: projectA, expectedRevision: 7, operationId: randomUUID(),
        roleId: 'prod-operator', name: '生产运维', description: '试图修改', capabilities: ['env.manage'],
      }, delegate.accessToken)).status, 403)
      a.equal((await call('project-management-server', {
        action: 'project.roles.delete', projectId: projectA, expectedRevision: 7, operationId: randomUUID(),
        roleId: 'prod-operator',
      }, delegate.accessToken)).status, 403)
      a.equal((await call('project-management-server', {
        action: 'project.roles.assign', projectId: projectA, expectedRevision: 7, operationId: randomUUID(),
        userId: delegate.userId, roleIds: ['project-delegate', 'prod-operator'],
      }, delegate.accessToken)).status, 403)

      a.equal((await call('project-management-server', {
        action: 'project.roles.create', projectId: projectA, expectedRevision: 7, operationId: randomUUID(),
        roleId: 'sub-env', name: '子环境角色', description: '', capabilities: ['env.manage'],
      }, delegate.accessToken)).status, 200)
      a.equal((await call('project-management-server', {
        action: 'project.roles.delete', projectId: projectA, expectedRevision: 8, operationId: randomUUID(),
        roleId: 'sub-env',
      }, delegate.accessToken)).status, 200)

      a.equal((await call('project-management-server', {
        action: 'project.roles.import', projectId: projectB, expectedRevision: 0, operationId: randomUUID(),
        sourceProjectId: projectOtherTeam,
      }, owner.accessToken)).status, 403)

      const imported = await call('project-management-server', {
        action: 'project.roles.import', projectId: projectB, expectedRevision: 0, operationId: randomUUID(),
        sourceProjectId: projectA,
      }, owner.accessToken)
      a.equal(imported.status, 200, JSON.stringify(imported.body))
      a.equal(imported.body.roles.length, 4)

      const projectC = randomUUID()
      const primary = { repositoryId: 'primary', identity: 'example.invalid/team/core', remoteUrl: 'https://example.invalid/team/core.git' }
      const secondary = { repositoryId: 'secondary', identity: 'example.invalid/team/tools', remoteUrl: 'https://example.invalid/team/tools.git' }
      const configured = { ...primary, mainBranch: 'release', defaultBranch: 'develop' }
      const branchProject = { ...baseDef('Project C', owner.userId), repositories: [configured, secondary] }
      a.equal((await call('project-management-server', { action: 'project.create', projectId: projectC, teamId: teamA.id, operationId: randomUUID(), definition: branchProject }, owner.accessToken)).status, 200)
      a.equal((await call('project-management-server', {
        action: 'project.roles.create', projectId: projectC, expectedRevision: 0, operationId: randomUUID(),
        roleId: 'mgr', name: '管理员', description: '', capabilities: ['project.manage'],
      }, owner.accessToken)).status, 200)
      a.equal((await call('project-management-server', {
        action: 'project.roles.assign', projectId: projectC, expectedRevision: 1, operationId: randomUUID(),
        userId: delegate.userId, roleIds: ['mgr'],
      }, owner.accessToken)).status, 200)
      a.equal((await call('project-management-server', {
        action: 'project.roles.import', projectId: projectC, expectedRevision: 2, operationId: randomUUID(),
        sourceProjectId: projectA,
      }, delegate.accessToken)).status, 403)

      const updateRepositories = (actor: { accessToken: string }, expectedRevision: number, repositories: ProjectRepository[]) =>
        call('project-management-server', {
          action: 'project.update', projectId: projectC, expectedRevision, operationId: randomUUID(),
          definition: { ...branchProject, repositories },
        }, actor.accessToken)
      const delegated = { ...configured, defaultBranch: 'dev' }
      a.equal((await updateRepositories(member, 1, [delegated, secondary])).status, 403)
      for (const repositories of [
        [{ ...configured, mainBranch: 'dev' }, secondary],
        [primary, secondary],
        [configured, { ...secondary, mainBranch: 'new' }],
        [secondary],
        [{ ...configured, identity: 'example.invalid/team/fork', remoteUrl: 'https://example.invalid/team/fork.git' }, secondary],
      ]) {
        a.equal((await updateRepositories(delegate, 1, repositories)).status, 403, JSON.stringify(repositories))
      }
      await observedOperation(flow, () => receiver.records, {
        name: 'projects.project.update', componentId: 'project-management-server', terminal: 'ok', parentOperations,
        event: 'project.committed', attributes: { 'project.id': projectC, revision: 2 },
      }, async (check: Assertions) => {
        const saved = await call('project-management-server', projectCliInput({
          action: 'project.update',
          values: {
            project: projectC, 'expected-revision': 1, 'operation-id': randomUUID(),
            definition: JSON.stringify({ ...branchProject, repositories: [secondary, delegated] }),
          },
        }), delegate.accessToken)
        check.equal(saved.status, 200)
        check.equal(saved.body.project.businessOwnerId, owner.userId)
        check.deepEqual(saved.body.project.repositories, [secondary, delegated])
      })
      const nextMain = { ...delegated, mainBranch: 'release/next' }
      const clearedDefault = { ...primary, mainBranch: 'release' }
      const concurrent = await Promise.all([
        updateRepositories(owner, 2, [secondary, nextMain]),
        updateRepositories(delegate, 2, [secondary, clearedDefault]),
      ])
      a.deepEqual(concurrent.map(result => result.status).sort(), [200, 409])
      const latest = (await call('project-management-server', { action: 'project.get', projectId: projectC }, owner.accessToken)).body.project
      a.equal(latest.revision, 3)
      a.deepEqual(latest.repositories, [secondary, concurrent[0].status === 200 ? nextMain : clearedDefault])
      const clearedMain = await updateRepositories(owner, 3, [{ ...primary, defaultBranch: 'dev' }, secondary])
      a.equal(clearedMain.status, 200)
      a.deepEqual(clearedMain.body.project.repositories, [{ ...primary, defaultBranch: 'dev' }, secondary])
      a.equal((await updateRepositories(delegate, 4, [primary])).status, 200)

      const wfSource = JSON.stringify({
        schemaVersion: 1,
        id: 'delegated-flow',
        title: '委派工作流模板',
        nodes: [
          { id: 'clarify', title: '需求澄清', join: 'all', roles: { responsible: ['任务负责人'] }, guidance: ['澄清目标'], completion: ['目标明确'] },
          { id: 'implement', title: '开发交付', roles: { responsible: ['研发工程师'] }, guidance: ['完成开发'], completion: ['自测通过'] },
        ],
        edges: [
          { id: 'clarify-implement', from: 'clarify', to: 'implement', kind: 'dependency', label: '澄清后开发' },
        ],
      }, null, 2)
      a.equal((await call('collaboration-workflow-server', {
        action: 'project.template.publish', projectId: projectA,
        operationId: randomUUID(), expectedRevision: 0,
        source: wfSource,
      }, member.accessToken)).status, 403)
      const pubWf = await call('collaboration-workflow-server', {
        action: 'project.template.publish', projectId: projectA,
        operationId: randomUUID(), expectedRevision: 0,
        source: wfSource,
      }, delegate.accessToken)
      a.equal(pubWf.status, 200, JSON.stringify(pubWf.body))

      const taskId = randomUUID()
      const taskCreate = await call('team-collaboration-server', {
        contractVersion: 1,
        action: 'task.create',
        scope: { projectId: projectA, taskId },
        operationId: randomUUID(),
        input: { title: 'Delegated Governance Task', goal: 'Verify task.manage', scope: 'Role check', completionCriteria: 'Done' },
      }, owner.accessToken)
      a.equal(taskCreate.status, 200, JSON.stringify(taskCreate.body))
      const taskView = await call('team-collaboration-server', {
        contractVersion: 1,
        action: 'task.view.get',
        scope: { projectId: projectA, taskId },
      }, owner.accessToken)
      a.equal(taskView.status, 200, JSON.stringify(taskView.body))
      a.equal((await call('team-collaboration-server', {
        contractVersion: 1,
        action: 'task.cancel',
        scope: { projectId: projectA, taskId },
        expected: { taskRevision: taskView.body.task.revision },
        operationId: randomUUID(),
        input: { reason: 'Unauthorized' },
      }, prodOp.accessToken)).status, 403)
      const delegateTaskCancel = await call('team-collaboration-server', {
        contractVersion: 1,
        action: 'task.cancel',
        scope: { projectId: projectA, taskId },
        expected: { taskRevision: taskView.body.task.revision },
        operationId: randomUUID(),
        input: { reason: 'Delegated task.manage governance' },
      }, delegate.accessToken)
      a.equal(delegateTaskCancel.status, 200, JSON.stringify(delegateTaskCancel.body))

      a.equal((await call('team-groups-server', { action: 'remove-member', groupId: teamA.id, userId: member.userId }, owner.accessToken)).status, 200)
      const memberAfterRemoval = (await call('project-management-server', { action: 'project.access.resolve', projectId: projectA }, member.accessToken)).body
      a.equal(memberAfterRemoval.access, 'public')
      a.deepEqual(memberAfterRemoval.capabilities, [])
    })
  } finally {
    await host?.close()
    await receiver.close()
    await root.query(`DROP DATABASE IF EXISTS "${dbName}" WITH (FORCE)`)
    await root.end()
    await rm(directory, { recursive: true, force: true })
  }
})

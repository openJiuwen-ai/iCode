// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { caseTest, checkpoint as assert } from '../../../../engineering/testing/flow-test.js'
import type { CallBusinessPlugin } from '../../../../framework/shared/plugin-contracts/calls.js'

caseTest('project list authorizes the business owner from visible teams without per-project reads', { category: 'unit', reason: 'Protects the startup project index from N+1 peer authorization and snapshot reloads; visible-groups already carries the caller role.' }, async () => {
  ;(globalThis as { BUNDLE_VERSION?: string }).BUNDLE_VERSION = 'test'
  const { default: projectManagement } = await import('../../../foundation/project-management/src/service/index.js')
  const projects = [
    { projectId: 'project-a', name: 'Project A', teamId: 'team-a', revision: 1, visibility: 'team', businessOwnerId: 'subject-a' },
    { projectId: 'project-b', name: 'Project B', teamId: 'team-b', revision: 1, visibility: 'team', businessOwnerId: 'other' },
  ]
  projects.push({ projectId: 'project-public', name: 'Public project', teamId: 'team-other', revision: 1, visibility: 'public', businessOwnerId: 'subject-a' })
  const peerCalls: string[] = []
  const reads: string[] = []
  let service: { initializeDependencies(initialize: CallBusinessPlugin, signal: AbortSignal): Promise<void>; call(input: unknown, principal: unknown, peer: unknown): Promise<any> } | undefined
  const ctx = {
    observe: { event() {}, run: async (_name: string, _attributes: unknown, run: (operation: unknown) => Promise<unknown>) => run({}) },
    provide: (id: string, value: typeof service) => { if (id === 'project-management-server') service = value },
  }
  const query = async (sql: string) => {
    if (!sql.startsWith('SELECT')) return { rows: [] }
    reads.push(sql)
    return { rows: projects.map(project => ({ id: project.projectId, team_id: project.teamId, document: { ...project, repositories: [] } })) }
  }
  const tx = { dialect: 'postgres', schema: 'project_management', query } as const
  const config = {
    initialization: { version: 1, providers: [] },
    database: {
      ...tx,
      transaction: async (run: (transaction: typeof tx) => Promise<unknown>) => run(tx),
    },
  }
  await projectManagement(ctx as never, config as never)
  const initializationCalls: string[] = []
  await service!.initializeDependencies(async (_component, input) => {
    const action = (input as { action: string }).action
    initializationCalls.push(action)
    return action === 'resources.complete' ? { ready: true, count: projects.length, discardedPreparations: 0 } : {}
  }, new AbortController().signal)
  assert.deepEqual(initializationCalls, ['resources.begin', 'resources.page', 'resources.complete'])
  reads.length = 0
  config.database.transaction = async () => { throw new Error('transaction is not used by project.list') }
  const peer = async (_component: string, input: { action: string }) => {
    peerCalls.push(input.action)
    if (input.action !== 'visible-groups') throw new Error(`unexpected peer action: ${input.action}`)
    return { revision: 1, groups: [
      { id: 'team-a', name: 'Team A', myRole: 'member', capabilities: [] },
      { id: 'team-b', name: 'Team B', myRole: 'admin', capabilities: [] },
    ] }
  }
  const result = await service!.call({ action: 'project.list' }, { subject: 'subject-a' }, peer)
  assert.deepEqual(peerCalls, ['visible-groups'])
  assert.equal(reads.length, 1)
  assert.deepEqual(result.projects.map((item: { project: { projectId: string }; permissions: { write: boolean } }) => [item.project.projectId, item.permissions.write]), [
    ['project-a', true],
    ['project-b', false],
    ['project-public', false],
  ])
})

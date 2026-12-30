// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { tableName } from '@icode-teams/plugin-sdk/host'
import { projectStore } from './store.js'
import { createHash, randomUUID } from 'node:crypto'
import type { CallBusinessPlugin } from '@icode-teams/plugin-sdk/host'
import type { PluginDatabase, PluginDatabaseTransaction } from '@icode-teams/plugin-sdk/host'
import { groupResourceCatalogueEntry, acquireGroupResourceReadFence, type GroupResourceReference, type GroupResourceProtection } from '../../../../foundation/team-groups/src/contract.js'
import type { Project } from '../contract.js'

export const projectResource = (project: Project): GroupResourceReference => ({
  resourceId: project.projectId, groupId: project.teamId, kind: '项目', name: project.name,
  revision: project.revision, requiredMemberIds: [project.businessOwnerId],
})

export async function fenceProjectWriter(tx: PluginDatabaseTransaction) {
  if (tx.dialect === 'postgres') {
    await tx.query("SELECT pg_advisory_xact_lock(hashtext('project-management-authorization'))")
    await tx.query('LOCK TABLE project_management.operations IN EXCLUSIVE MODE')
  } else if (tx.dialect === 'mysql') {
    const lock = await tx.query(`SELECT id FROM ${tableName(tx, 'authorization_lock')} WHERE id=1 FOR UPDATE`)
    if (lock.rows.length !== 1) throw new Error('Missing project authorization lock')
  }
  await acquireGroupResourceReadFence(tx)
}

export async function protectProject(peer: CallBusinessPlugin, project: Project) {
  const result = await peer('team-groups-server', { action: 'resource.protect', reference: projectResource(project) }) as GroupResourceProtection
  if (!result || typeof result.fence !== 'string' || !/^[0-9a-f-]{36}$/.test(result.fence)) throw new Error('invalid project lifecycle protection response')
  return result.fence
}

export async function confirmProject(peer: CallBusinessPlugin, project: Project) {
  const fence = await protectProject(peer, project)
  const result = await peer('team-groups-server', { action: 'resource.confirm', reference: projectResource(project), fence }) as { confirmed: boolean }
  if (result?.confirmed !== true) throw new Error('invalid project lifecycle confirmation response')
}

export async function initializeProjectResources(db: PluginDatabase, initialize: CallBusinessPlugin, checked: (row: { id: string; team_id: string; owner_team_id?: string | null; document: Project }, id: string) => Project, signal: AbortSignal) {
  const publish = async (tx: PluginDatabaseTransaction) => {
    await fenceProjectWriter(tx)
    const rows = (await projectStore(tx).listProjectReferences<{ id: string; team_id: string; owner_team_id?: string | null; document: Project }>([])).rows
    const references = rows.map(row => { try { return projectResource(checked(row, row.id)) } catch (error) { throw new Error(`project lifecycle integrity failed for ${row.id}`, { cause: error }) } })
    const digest = createHash('sha256')
    for (const value of [...references].sort((a, b) => a.resourceId < b.resourceId ? -1 : a.resourceId > b.resourceId ? 1 : 0)) digest.update(groupResourceCatalogueEntry(value))
    const token = randomUUID()
    await initialize('team-groups-server', { action: 'resources.begin', token, count: references.length, digest: digest.digest('hex') })
    for (let index = 0; index < references.length; index += 200) await initialize('team-groups-server', { action: 'resources.page', token, references: references.slice(index, index + 200) })
    const result = await initialize('team-groups-server', { action: 'resources.complete', token }) as { ready: boolean; count: number; discardedPreparations: number }
    if (result?.ready !== true || result.count !== references.length || !Number.isSafeInteger(result.discardedPreparations) || result.discardedPreparations < 0) throw new Error('project lifecycle catalogue was not confirmed')
    return result
  }
  return db.dialect === 'sqlite' ? publish(db) : db.transaction(publish, { signal })
}


export function projectMutations(db: PluginDatabase) {
  let last: Promise<void> = Promise.resolve()
  return async function serialize<T>(body: () => Promise<T>) {
    if (db.dialect !== 'sqlite') return body()
    const before = last
    let done!: () => void
    last = new Promise(resolve => { done = resolve })
    await before
    try { return await body() } finally { done() }
  }
}

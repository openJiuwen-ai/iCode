// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { runSql, tableName } from './portable.js'
import type { TaskPersonalAction, TaskPersonalWork } from '../../contracts/task-kernel.js'
import type { KernelAccess, NodeRow, RequestRow, TaskRow, Tx } from './task-kernel-common.js'
import { currentNodes, isTaskManager } from './task-kernel-common.js'
import { readyProof } from './task-kernel-applicability.js'

export async function personalTaskWork(tx: Tx, task: TaskRow, subject: string, access: KernelAccess): Promise<TaskPersonalWork> {
  const actions: TaskPersonalAction[] = []
  if (['completed', 'cancelled'].includes(task.status) || !access.permissions.contribute) return { actions, waiting: 'none' }
  const canManageTask = isTaskManager(access, subject, task)
  const nodes = await currentNodes(tx, task.id)
  const requests = (await runSql<RequestRow>(tx, `SELECT id,kind,node_id,round_id,task_revision,node_revision,body,actor_id,status FROM ${tableName(tx,'task_kernel_requests')} WHERE task_id=$1 AND status='pending'`, [task.id])).rows
  const results = (await runSql<{ node_id: string; round_id: string }>(tx, `SELECT DISTINCT node_id,round_id FROM ${tableName(tx,'task_kernel_content')} WHERE task_id=$1 AND kind='result'`, [task.id])).rows
  if (canManageTask && requests.some(request => request.node_id === null)) actions.push({ kind: 'review' })
  let waitingUpstream = false
  for (const node of nodes) {
    if (['completed', 'not-applicable'].includes(node.state)) continue
    const mine = node.owner_id === subject, decision = canManageTask || mine
    if (!decision) continue
    const scope = { nodeId: node.node_id, nodeTitle: node.title }
    if (requests.some(request => request.node_id === node.node_id)) { actions.push({ kind: 'review', ...scope }); continue }
    const readiness = await inspectReadiness(tx, task, node)
    if (readiness !== 'ready') {
      waitingUpstream ||= mine
      if (readiness === 'assessment' && canManageTask) actions.push({ kind: 'assess', ...scope })
      continue
    }
    if (results.some(result => result.node_id === node.node_id && result.round_id === node.round_id)) actions.push({ kind: 'confirm', ...scope })
    else if (mine) actions.push({ kind: node.state === 'recheck' ? 'rework' : node.state === 'pending' ? 'start' : 'continue', ...scope })
  }
  return { actions, waiting: actions.length ? 'none' : waitingUpstream ? 'upstream' : 'members' }
}

async function inspectReadiness(tx: Tx, task: TaskRow, node: NodeRow): Promise<'ready' | 'upstream' | 'assessment'> {
  try { await readyProof(tx, task, node); return 'ready' }
  catch (error) {
    const code = (error as { code?: string }).code
    if (code === 'conditions-unmet') return 'upstream'
    if (code === 'confirmation-required' || code === 'basis-changed' || code === 'unsupported') return 'assessment'
    throw error
  }
}

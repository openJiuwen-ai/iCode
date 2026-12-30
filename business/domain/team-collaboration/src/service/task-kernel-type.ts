// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { runSql, tableName } from './portable.js'
import type { PluginDatabase } from '@icode-teams/plugin-sdk/host'
import type { CallBusinessPlugin } from '@icode-teams/plugin-sdk/host'
import type { TaskTypeConfiguration, TaskTypePreview } from '../../contracts/task-kernel.js'
import { checkedTaskFlow } from '../../contracts/task-kernel.js'
import type { KernelAccess, KernelInput, NodeRow, TaskRow, Tx } from './task-kernel-common.js'
import { bad, contributor, currentNodes, loadTask, mutable, nodeDto } from './task-kernel-common.js'
import { canonical } from './task-kernel-flow.js'
import { prepareConfiguredTemplate, prepareTypeConfiguration, typeConfigurationBasis } from './task-kernel-configuration.js'
import type { PreparedTemplate } from './task-kernel-template.js'

export interface PreparedTypeChange { configuration: TaskTypeConfiguration; taskRevision: number; flowRevision: number; template?: PreparedTemplate }

export async function prepareTypeChange(db: PluginDatabase, peer: CallBusinessPlugin, access: KernelAccess, projectId: string, taskId: string, subject: string, input: KernelInput, hasPeerPlugin?: (componentId: string) => boolean): Promise<PreparedTypeChange> {
  const task = await loadTask(db, projectId, taskId)
  mutable(task)
  if (task.purpose !== 'ordinary') return bad(422, 'conditions-unmet', 'template trials retain their fixed task type')
  const configuration = await prepareTypeConfiguration(db, peer, access, projectId, input.typeKey!, hasPeerPlugin)
  if (input.configuration && canonical(input.configuration) !== canonical(typeConfigurationBasis(configuration))) return bad(409, 'basis-changed', 'task type configuration changed; preview the current default template again')
  const basis = { configuration, taskRevision: task.revision, flowRevision: task.flow_revision }
  if (!input.defaultTemplate) return basis
  const template = await prepareConfiguredTemplate(db, peer, access, projectId, `type-change:${taskId}:${task.flow_revision + 1}`, subject, { typeKey: input.typeKey, ownerId: task.owner_id } as KernelInput, { hasPeerPlugin })
  if (!template.configuration || canonical(template.configuration) !== canonical(configuration)) return bad(409, 'basis-changed', 'task type configuration changed during preparation')
  try { checkedTaskFlow({ nodes: template.nodes, edges: template.edges }, 'change') } catch { return bad(400, 'invalid-input', 'the configured default template exceeds the task flow contract') }
  return { ...basis, template }
}

export async function hasTaskExecutionRecords(tx: Tx, task: TaskRow, nodes: NodeRow[]): Promise<boolean> {
  if (task.started || nodes.some(node => node.state !== 'pending' || node.revision > 1 || node.round_no > 1)) return true
  const row = (await runSql<{ recorded: boolean }>(tx, `SELECT
    EXISTS (SELECT 1 FROM ${tableName(tx,'task_kernel_content')} WHERE task_id=$1) OR
    EXISTS (SELECT 1 FROM ${tableName(tx,'task_kernel_decisions')} WHERE task_id=$1 AND kind<>'task-type-change') OR
    EXISTS (SELECT 1 FROM ${tableName(tx,'task_kernel_requests')} WHERE task_id=$1 AND kind<>'type') OR
    EXISTS (SELECT 1 FROM ${tableName(tx,'task_kernel_changes')} WHERE task_id=$1 AND kind NOT IN ('task.create','task.created','task.updated','task.type.change','task.type.propose')) AS recorded`, [task.id])).rows[0]
  if (typeof row?.recorded !== 'boolean') throw new Error('invalid task execution record query')
  return row.recorded
}

export async function taskTypePreview(db: PluginDatabase, peer: CallBusinessPlugin, access: KernelAccess, projectId: string, taskId: string, subject: string, typeKey: string, hasPeerPlugin?: (componentId: string) => boolean): Promise<TaskTypePreview> {
  contributor(access)
  const configuration = await prepareTypeConfiguration(db, peer, access, projectId, typeKey, hasPeerPlugin)
  const prepared = await prepareTypeChange(db, peer, access, projectId, taskId, subject, { typeKey, configuration: typeConfigurationBasis(configuration), defaultTemplate: {} } as KernelInput, hasPeerPlugin)
  return db.transaction(async tx => {
    const task = await loadTask(tx, projectId, taskId), nodes = await currentNodes(tx, taskId)
    mutable(task)
    const template = prepared.template!
    if (prepared.taskRevision !== task.revision || prepared.flowRevision !== task.flow_revision) return bad(409, 'revision-conflict', 'task changed during preview; read it again')
    const row = (await runSql<{ sequence: string }>(tx, `SELECT sequence FROM ${tableName(tx,'task_kernel_change_heads')} WHERE task_id=$1`, [taskId])).rows[0]
    const expectedChangeSequence = Number(row?.sequence)
    if (!Number.isSafeInteger(expectedChangeSequence) || expectedChangeSequence < 0) throw new Error('invalid task change sequence')
    return { contractVersion: 1, subject, access: 'member', taskId, taskRevision: task.revision, typeKey, typeName: configuration.type.name,
      configuration: typeConfigurationBasis(configuration), defaultTemplate: { expectedNodes: nodes.map(node => ({ nodeId: node.node_id, nodeRevision: node.revision, roundId: node.round_id })), expectedChangeSequence },
      hasExecutionRecords: await hasTaskExecutionRecords(tx, task, nodes), retiringNodes: nodes.map(nodeDto), flow: { nodes: template.nodes, edges: template.edges } as TaskTypePreview['flow'], templateRef: template.reference }
  }, { readOnlySnapshot: true })
}

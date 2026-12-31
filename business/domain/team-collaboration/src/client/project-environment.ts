// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { ClientRequestIdentity, CallClientPlugin } from '@icode-teams/plugin-sdk/host'
interface DirectoryBinding {projectId:string;bindingId:string;revision:number;root:string}
interface ExecutionInstance {owner:{adapterId:string;instanceId:string;environment:'local'};name:string;selected?:boolean;disabledReason?:string;capability:{status:string;reason?:string}}
interface ExecutionPlan {configuration:{role:string;model:string};configurationRevision:string;instanceRevision:string;instanceName:string;roleName:string;modelName:string}

const object = (value: unknown): Record<string, any> => {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('项目执行环境响应无效')
  return value as Record<string, any>
}
type Unavailable =
  | { available: false; setup: 'directory'; reason: string }
  | { available: false; setup: 'agent'; reason: string; binding: DirectoryBinding; selectionRevision: number; root: string; instanceName?: string }
export type ProjectExecutionEnvironment = Unavailable | {
  available: true; binding: DirectoryBinding; selectionRevision: number; root: string
  instance: ExecutionInstance; plan: ExecutionPlan
}

export async function projectExecutionEnvironment(projectId: string, identity: Pick<ClientRequestIdentity, 'subject' | 'serviceBindingId'>, call: CallClientPlugin, selectedDirectory?: unknown): Promise<ProjectExecutionEnvironment> {
  const resolved = object(selectedDirectory ?? await call('project-management', { action: 'binding.selected', projectId, expectedIdentity: identity }))
  if (resolved.contractVersion !== 1 || typeof resolved.valid !== 'boolean') throw new Error('本机项目目录检查响应无效')
  if (!resolved.valid) {
    if (typeof resolved.diagnostic !== 'string') throw new Error('本机项目目录缺少失败原因')
    return { available: false, setup: 'directory', reason: resolved.diagnostic }
  }
  const binding = resolved.binding as DirectoryBinding, selection = object(resolved.selection)
  if (resolved.subject !== identity.subject || !binding || binding.projectId !== projectId || binding.root !== resolved.root || !binding.root || !Number.isSafeInteger(binding.revision) || binding.revision < 1 || selection.bindingId !== binding.bindingId || !Number.isSafeInteger(selection.revision) || selection.revision < 1) throw new Error('本机项目目录依据已变化，请重新检查')
  const listing = object(await call('agent-management', { action: 'work.instances' }))
  if (listing.contractVersion !== 1 || !Array.isArray(listing.instances)) throw new Error('iCode 实例响应无效')
  const selected = listing.instances.filter((item: ExecutionInstance) => item.selected)
  if (selected.length !== 1 || selected[0].disabledReason || selected[0].capability?.status !== 'supported') {
    const single = selected.length === 1 ? selected[0] as ExecutionInstance : undefined
    const reason = single?.disabledReason ?? (single && single.capability?.status !== 'supported' && typeof single.capability?.reason === 'string' && single.capability.reason ? single.capability.reason : undefined) ?? '请先在 Agent 管理中关联可用的 iCode 实例。'
    return { available: false, setup: 'agent', reason, binding, selectionRevision: selection.revision, root: resolved.root, ...(single?.name ? { instanceName: single.name } : {}) }
  }
  const instance = selected[0] as ExecutionInstance
  if (!instance.owner || instance.owner.environment !== 'local' || typeof instance.owner.adapterId !== 'string' || !instance.owner.adapterId || typeof instance.owner.instanceId !== 'string' || !instance.owner.instanceId) throw new Error('iCode 实例身份无效')
  const plan = object(await call('agent-management', { action: 'work.preview', owner: instance.owner }))
  if (plan.available === false) {
    if (typeof plan.reason !== 'string') throw new Error('iCode 配置缺少失败原因')
    const instanceName = typeof plan.instanceName === 'string' && plan.instanceName ? plan.instanceName : instance.name
    return { available: false, setup: 'agent', reason: plan.reason, binding, selectionRevision: selection.revision, root: resolved.root, ...(instanceName ? { instanceName } : {}) }
  }
  if (typeof plan.configuration?.role !== 'string' || !plan.configuration.role || typeof plan.configuration.model !== 'string' || !plan.configuration.model || ['configurationRevision','instanceRevision','instanceName','roleName','modelName'].some(key=>typeof plan[key]!=='string'||!plan[key])) throw new Error('iCode 角色或模型配置无效')
  return { available: true, binding, root: resolved.root, selectionRevision: selection.revision, instance, plan: plan as ExecutionPlan }
}

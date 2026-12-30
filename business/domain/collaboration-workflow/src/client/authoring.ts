// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { ClientPluginConfig } from '@icode-teams/plugin-sdk/host'
import { checkedClientRequestIdentity, type CallClientPlugin, type ClientRequestIdentity } from '@icode-teams/plugin-sdk/host'
import { checkedSharedAuthoringCommand, checkedAuthoringCommand, fields, identifier, object, type WorkflowAuthoring, type WorkflowAuthoringWorkCommand } from '../../contracts/authoring.js'
import type { WorkContext, WorkLaunchInstance, WorkLaunchIntent, WorkLaunchReceipt } from '@icode-teams/plugin-sdk/foundation/agent-runtime/work-launch'
import { canonical, sha256 } from '../shared/source.js'
import { collaborationCommands } from './cli.js'

export const authoringBusiness = (requestId:string,shared=false) => ({componentId:'collaboration-workflow',purpose:shared?'shared-workflow-authoring':'workflow-authoring',objects:[{type:shared?'shared-template-authoring':'workflow-authoring',id:requestId}]})
const authoringCommandIds = (record: WorkflowAuthoring) => 'kind' in record.basis && record.basis.kind === 'shared'
  ? { read: 'shared-authoring-read', save: 'shared-draft-save' } : { read: 'authoring-read', save: 'draft-save' }
export const authoringSourceRules = 'Edit the returned draft.source, otherwise basis.source. Preserve other nodes, standards and edges. Every new task template has exactly one first node titled 任务分析, referencing a standard with nodeType:"task-analysis", join all and no dependency/conditional predecessor. All subsequent nodes are reachable from it by dependency/conditional edges; information and rework edges are not prerequisites. Reuse the existing analysis node instead of adding a duplicate. Historical fixed sources remain readable; upgrading requires an explicit new definition version. Standards retain purpose, roles, inputs/outputs/configuration with type/required/description, guidance, completion, confirmation and display. Bind required node inputs to actual data: {kind:"task",field:"goal"} or {kind:"node",nodeId:"<actual upstream id>",output:"<declared output>"}, with matching type and a dependency ancestor. Edges require id/from/to/kind/label; label is nonblank. conditional/rework edges must include condition:{nodeId:"<from node id>",output:"<declared output on from node>",equals:<literal matching output type>}; dependency/information edges must not include condition. display.icon is nonblank; display.fields name declared fields. Source is bounded collaboration-ts-v1 pure data, usually export default defineWorkflow({...}); no imports or arbitrary JavaScript.'
export function authoringEditing(record: WorkflowAuthoring) {
  const sourceFile = `.teams/collaboration/${record.basis.manifest.id}.ts`
  const path = (id: string) => ['business', ...collaborationCommands.find(command => command.id === id)!.definition.path]
  return {
    sourceFile, draftRevision: record.draft?.revision ?? 0,
    sourceRules: authoringSourceRules,
    validate: { argv: [...path('validate'), '--source-file', sourceFile, '--receipt', '--json'] },
    save: { argv: [...path(authoringCommandIds(record).save), '--project', record.projectId, '--team', record.teamId, '--request', record.requestId, '--source-file', sourceFile, '--expected-revision', String(record.draft?.revision ?? 0), '--receipt', '--json'], requiredOptions: ['operation-id'] },
  }
}

export function authoringContext(record: WorkflowAuthoring, guidance: { id: string; componentId: string }): WorkContext {
  const reference = { componentId: 'collaboration-workflow', kind: 'authoring-basis', id: record.requestId, revision: { kind: 'published-version' as const, value: record.basisSha256 } }
  const ids = authoringCommandIds(record)
  const read = collaborationCommands.find(command => command.id === ids.read)!
  const entry = [
    `这是已绑定项目、目录和 CLI 的模板编写入口。先读取已交付的 ${guidance.id} Skill；已读过则复用。正常编辑直接按下列固定定位读取当前草稿，不重新初始化安装。`,
    `读取命令："$ICODE_TEAMS_CLI" business ${read.definition.path.join(' ')} --project ${record.projectId} --team ${record.teamId} --request ${record.requestId} --json`,
    '本次读取会返回完整当前源及 editing：含 sourceFile、sourceRules、当前草稿修订、validate.argv 和 save.argv。普通节点编辑按这些材料执行，复杂控制/资源才加载模板参考。校验和保存直接使用返回的 argv（已含 --receipt 完整诊断/提交回执），保存只追加 --operation-id <稳定操作ID>，不自行重建父命令路径。后续修改使用已确认回执的新修订及新操作 ID。',
    '不要先 ls/glob 目录、pwd、echo/env 探测绑定、查询状态或顶层/领域帮助。固定 read、validate、draft save 无需帮助；只有确实不熟悉的额外动作才读一次该动作帮助。JSON 原样接收，不加 head/tail/grep 截断，也不把异常改成空结果。真实错误按原错误处理，不探索另一个安装。',
    '编辑选定目录中的 .teams/collaboration/<模板ID>.ts；CLI 会把显式给定的相对文件路径按调用目录解析一次，无需探测路径或改绝对路径重试。读取固定依据→编辑→validate→返回的保存动作；共享请求必须保持 shared 路径。仅返回草稿，保留当前修订与原操作身份，不自动发布或应用。',
  ].join('\n\n')
  return {
    summary: `${record.instruction.length > 1200 ? record.instruction.slice(0, 1200) + '…' : record.instruction}\n\n请按已有模板和节点规范编写协作模板草稿，保留现有节点的业务身份；校验后保存草稿，交由负责人审阅发布。`,
    details: `${entry}\n\n${record.instruction}\n\nGenerate a collaboration-ts-v1 source in the selected project directory. Preserve stable node IDs and increment changed standards.`,
    sources: [reference], basis: [reference], guidance: [{ componentId: `skill-${guidance.id}`, kind: 'orchestration-guidance', id: guidance.id }],
    reads: [{ componentId: 'collaboration-workflow', commandId: ids.read, values: { project: record.projectId, team: record.teamId, request: record.requestId } }],
    returns: [{ componentId: 'collaboration-workflow', commandId: ids.save, values: { project: record.projectId, team: record.teamId, request: record.requestId } }], skills: [],
  }
}

export async function workflowAuthoringClient(raw: unknown, call: CallClientPlugin, config: Pick<ClientPluginConfig, 'businessUrl'>, guidance: { id: string; componentId: string }, expected?: ClientRequestIdentity) {
  const input = object(raw), shared=String(input.action).startsWith('shared.'), action=shared?String(input.action).slice(7):input.action
  if (!config.businessUrl) throw new Error('Workflow authoring service binding unavailable')
  const identity = checkedClientRequestIdentity(await call('account-access', { action: 'request-identity' }))
  const serviceBinding = new URL(config.businessUrl).href
  if (identity.serviceBindingId !== `sha256:${sha256(serviceBinding)}` || expected && canonical(identity) !== canonical(expected)) throw new Error('Workflow authoring request identity changed')
  const checkIdentity = async () => { if (canonical(checkedClientRequestIdentity(await call('account-access', { action: 'request-identity' }))) !== canonical(identity)) throw new Error('Workflow authoring account changed') }
  const peer = (componentId: string, command: unknown) => call(componentId, command)
  const service = (command: unknown) => call('account-access', { action: 'invoke-bound', componentId: 'collaboration-workflow-server', expectedIdentity: identity, input: command })
  const authorized = async (projectId: string, teamId: string,sharedMode=shared) => {
    const access = object(await peer('project-management', { action: 'project.access.resolve', projectId }))
    if (access.contractVersion !== 1 || access.projectId !== projectId || access.teamId !== teamId || access.subject !== identity.subject || access.access !== 'member' || access.permissions?.read !== true || !Array.isArray(access.capabilities) || !sharedMode && !access.capabilities.includes('workflow.manage')) throw new Error(sharedMode?'Current project membership is required for the execution environment':'workflow.manage capability or current project business owner access is required')
  }
  const read = async (projectId: string, teamId: string, requestId: string,sharedMode=shared): Promise<WorkflowAuthoring> => {
    const command={action:sharedMode?'shared.authoring.get':'authoring.get',projectId,teamId,requestId}
    const record = object(await service(sharedMode?checkedSharedAuthoringCommand(command):checkedAuthoringCommand(command))) as unknown as WorkflowAuthoring
    if (record.contractVersion !== 1 || record.projectId !== projectId || record.teamId !== teamId || record.requestId !== requestId || record.createdBy !== identity.subject || record.basisSha256 !== sha256(canonical(record.basis)) || sharedMode !== ('kind' in record.basis && record.basis.kind === 'shared')) throw new Error('Workflow authoring basis does not match this request')
    return record
  }
  if (input.action === 'work.authorize') {
    fields(input, ['action', 'projectId', 'business']); identifier(input.projectId)
    const business = object(input.business), objects = business.objects
    if (!Array.isArray(objects) || objects.length !== 1) throw new Error('Invalid authoring business object')
    identifier(objects[0]?.id)
    const sharedMode=business.purpose==='shared-workflow-authoring'
    if (canonical(business) !== canonical(authoringBusiness(objects[0].id,sharedMode))) throw new Error('Invalid authoring business authority')
    const access = object(await peer('project-management', { action: 'project.access.resolve', projectId: input.projectId }))
    if (typeof access.teamId !== 'string') throw new Error('Project team unavailable')
    await read(input.projectId, access.teamId, objects[0].id,sharedMode)
    return { subject: identity.subject, serviceBinding }
  }
  if (action === 'authoring.read') {
    fields(input, ['action', 'projectId', 'teamId', 'requestId'])
    const record = await read(input.projectId, input.teamId, input.requestId)
    return { editing: authoringEditing(record), authoring: record }
  }
  if (!String(action).startsWith('authoring.work.')) return service(shared?checkedSharedAuthoringCommand(input):checkedAuthoringCommand(input))
  const command = {...input,action} as unknown as WorkflowAuthoringWorkCommand
  identifier(command.projectId); identifier(command.teamId)
  const common = ['action', 'projectId', 'teamId']
  if (command.action === 'authoring.work.options') fields(input, common)
  else {
    identifier(command.requestId)
    fields(input, [...common, 'requestId', ...(command.action === 'authoring.work.prepare' ? ['instruction', 'basis', 'directory', 'owner', 'configuration'] : [])])
    if (!['authoring.work.prepare', 'authoring.work.start', 'authoring.work.get', 'authoring.work.reconcile'].includes(command.action)) throw new Error('Unknown authoring work action')
  }
  await authorized(command.projectId, command.teamId)
  const options = async () => {
    const inventory = object(await peer('project-management', { action: 'binding.list', projectId: command.projectId, expectedIdentity: identity }))
    if (inventory.contractVersion !== 1 || !Array.isArray(inventory.bindings)) throw new Error('Invalid project directory inventory')
    const selected = inventory.bindings.filter((binding: Record<string, unknown>) => binding.bindingId === inventory.selection?.bindingId)
    if (selected.length !== 1) throw new Error('Select a project directory on this device before authoring')
    const binding = object(selected[0])
    if (binding.projectId !== command.projectId) throw new Error('Selected directory belongs to another project')
    const directory = { bindingId: binding.bindingId, expectedRevision: binding.revision }
    const resolved = object(await peer('project-management', { action: 'binding.resolve', projectId: command.projectId, ...directory, expectedIdentity: identity }))
    if (resolved.contractVersion !== 1 || resolved.subject !== identity.subject || resolved.valid !== true || typeof resolved.root !== 'string' || resolved.binding?.bindingId !== directory.bindingId || resolved.binding?.revision !== directory.expectedRevision || resolved.binding?.projectId !== command.projectId) throw new Error('The selected project directory is unavailable')
    const listing = object(await peer('agent-management', { action: 'work.instances' }))
    if (listing.contractVersion !== 1 || !Array.isArray(listing.instances)) throw new Error('Invalid managed Agent inventory')
    const current = (listing.instances as WorkLaunchInstance[]).filter(instance => instance.selected === true)
    if (current.length !== 1 || current[0].disabledReason || current[0].capability.status !== 'supported' || current[0].owner.environment !== 'local') throw new Error('Select an available local Agent instance in Agent management')
    const defaults = object(await peer('agent-management', { action: 'work.defaults', owner: current[0].owner }))
    if (defaults.contractVersion !== 1 || canonical(defaults.owner) !== canonical(current[0].owner) || typeof defaults.configuration?.role !== 'string' || typeof defaults.configuration?.model !== 'string') throw new Error('Managed Agent launch defaults are unavailable')
    return { contractVersion: 1, directory, root: resolved.root, instance: current[0], configuration: { role: defaults.configuration.role, model: defaults.configuration.model } }
  }
  if (command.action === 'authoring.work.options') return options()
  let record: WorkflowAuthoring
  const expectedAuthority = { subject: identity.subject, serviceBinding }
  let receipt: WorkLaunchReceipt
  if (command.action === 'authoring.work.prepare') {
    const selected = await options()
    if (canonical(command.directory) !== canonical(selected.directory) || canonical(command.owner) !== canonical(selected.instance.owner) || canonical(command.configuration) !== canonical(selected.configuration)) throw new Error('Project directory or selected Agent configuration changed; refresh before preparing')
    const reservation={action:shared?'shared.authoring.reserve':'authoring.reserve',projectId:command.projectId,teamId:command.teamId,requestId:command.requestId,instruction:command.instruction,basis:command.basis}
    await service(shared?checkedSharedAuthoringCommand(reservation):checkedAuthoringCommand(reservation))
    record = await read(command.projectId, command.teamId, command.requestId)
    const intent: WorkLaunchIntent = { contractVersion: 1, requestId: command.requestId, projectId: command.projectId, business: authoringBusiness(command.requestId,shared), directory: command.directory, owner: command.owner, configuration: command.configuration, mode: { kind: 'new' } }
    receipt = await peer('agent-management', { action: 'work.prepare', expectedAuthority, intent, context: authoringContext(record, guidance) }) as WorkLaunchReceipt
  } else {
    record = await read(command.projectId, command.teamId, command.requestId)
    receipt = await peer('agent-management', { action: command.action.replace('authoring.', ''), requestId: command.requestId, expectedAuthority }) as WorkLaunchReceipt
  }
  await checkIdentity()
  if (receipt?.contractVersion !== 1 || receipt.requestId !== command.requestId || canonical(receipt.authority) !== canonical(expectedAuthority) || receipt.intent?.projectId !== command.projectId || canonical(receipt.intent.business) !== canonical(authoringBusiness(command.requestId,shared)) || receipt.context?.basis?.[0]?.revision.value !== record.basisSha256) throw new Error('Managed authoring receipt does not match its fixed request')
  await read(command.projectId, command.teamId, command.requestId)
  return { authoring: record, receipt }
}

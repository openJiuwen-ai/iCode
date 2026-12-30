// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { appendFile, mkdir, readFile, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { isAbsolute, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createHash, randomUUID } from 'node:crypto'
import { AsyncLocalStorage } from 'node:async_hooks'
import { CliRegistry } from '../../../../framework/shared/cli/cli-registry.js'
import type { CallClientPlugin } from '../../../../framework/shared/plugin-contracts/calls.js'
import type { ClientPluginConfig } from '../../../../framework/shared/plugin-contracts/client-service.js'
import { scopedPluginCliInventory, scopedPluginCliValues } from '../../../../framework/shared/plugin-validation/cli-scope.js'
import { configurationQueryFixture } from '../configuration/query-fixture.js'
import { taskQueryFixture } from '../team-collaboration/task-query-fixture.js'
import { taskKernelCliContributions } from '../../../domain/team-collaboration/src/client/task-kernel-cli.js'
import { taskConfigurationAssistant } from '../../../domain/team-collaboration/src/client/assistant.js'
import { ContextPackages } from '../../../foundation/agent-execution/src/client/context-package.js'
import { taskConfigurationCli, executeConfigurationCli } from '../../../domain/team-collaboration/src/client/task-configuration-cli.js'
import { collaborationCommands, executeWorkflowCli } from '../../../domain/collaboration-workflow/src/client/cli.js'
import { initialTaskTemplates } from '../../../domain/collaboration-workflow/src/service/default-task-templates.js'
import { builtinTemplate } from '../../../domain/collaboration-workflow/src/service/builtin-templates.js'
import { trialCreateInput } from '../../../domain/collaboration-workflow/src/client/ui/workflow-live-model.js'
import { taskAssistantSessionScope } from '../../../domain/team-collaboration/src/shared/assistant-scope.js'
import { checkedBusinessInvocationContext, isConfigurationInvocation, resolvedBusinessCliScope, type BusinessInvocationContext, type BusinessCliCapability } from '@icode-teams/plugin-sdk/foundation/agent-runtime/cli-scope'
import type { ContextPackageCommand, ContextPackagePlan } from '@icode-teams/plugin-sdk/foundation/agent-runtime/context-package'

const [folder, mode, access] = process.argv.slice(2)
if (!folder || !isAbsolute(folder) || !['configuration', 'configuration-project', 'project', 'task', 'node', 'trial'].includes(mode) || !['readonly', 'writes'].includes(access)) throw new Error('Usage: native-scenarios.ts /absolute/new-directory configuration|configuration-project|project|task|node|trial readonly|writes')
await mkdir(folder, { mode: 0o700 })
const configuration = mode.startsWith('configuration') ? await configurationQueryFixture() : undefined, task = configuration ? undefined : await taskQueryFixture()
const backendLog = join(folder, 'backend.jsonl'), registry = new CliRegistry(), projectId = task?.projectId ?? 'project-a', teamId = task?.teamId ?? 'team-a', taskId = randomUUID(), requestId = randomUUID()
const canonical = (value: unknown) => JSON.stringify(value, (_key, item) => item && typeof item === 'object' && !Array.isArray(item) ? Object.fromEntries(Object.entries(item).sort(([a], [b]) => a.localeCompare(b))) : item)
const sha256 = (value: string) => createHash('sha256').update(value).digest('hex')
let nodeId: string | undefined, expected: Record<string, unknown> = {}, workspace = join(folder, 'workspace')
let originalPreparation: unknown
let ownerAssistant: ReturnType<typeof taskConfigurationAssistant> | undefined, ownerCall: CallClientPlugin | undefined, ownerPlan: ContextPackagePlan | undefined
const plans = new Map<string, ContextPackagePlan>()
const target = { scene:'project-task-configuration',projectId,teamId }
const configurationBackend = async (command: any, phase = 'command') => {
  const before = configuration!.peers.length
  await appendFile(backendLog, JSON.stringify({ at: new Date().toISOString(), kind: 'business', phase, action: command.action }) + '\n')
  try { return command.action === 'task.configuration.effective' ? await configuration!.effective(command) : command.action.startsWith('task.configuration.') ? await configuration!.config(command) : await configuration!.workflow(command) }
  finally { for (const action of configuration!.peers.slice(before)) await appendFile(backendLog, JSON.stringify({ at: new Date().toISOString(), kind: 'peer', phase, action }) + '\n') }
}
if (task && mode !== 'project') {
  const fixed = builtinTemplate(teamId, projectId, initialTaskTemplates[0].manifest.id, initialTaskTemplates[0].version)!
  const input = mode === 'trial' ? trialCreateInput(fixed, '模板验证任务', '核对默认流程', '给出核对结果', 'owner', 'default', undefined, true) : { title: '支付接口检查', goal: '核对支付接口幂等与重试', completionCriteria: '给出检查结果' }
  await task.invoke({ contractVersion: 1, action: 'task.create', scope: { projectId, taskId }, operationId: 'seed-task', input })
  const view = await task.invoke({ contractVersion: 1, action: 'task.view.get', scope: { projectId, taskId } }) as any
  nodeId = mode === 'node' ? view.nodes[0].nodeId : undefined
  await task.invoke({ contractVersion: 1, action: 'progress.append', scope: { projectId, taskId, nodeId: view.nodes[0].nodeId }, operationId: 'seed-progress', input: { entryId: 'seed-progress', roundId: view.nodes[0].round.roundId, text: '已完成接口清单核对', requirementRevision: view.task.requirementRevision, flowRevision: view.task.flowRevision } })
  expected = { taskTitle: view.task.title, taskState: view.task.status, ownerId: view.task.ownerId, ownerName: view.task.ownerId === 'owner' ? '查询验证 Owner' : view.task.ownerId, progress: '已完成接口清单核对', taskPurpose: view.task.purpose, initialNodeTitle: view.nodes[0].title }
}
const businessUrl = 'https://provided-configuration.example/', serviceBindingId = configuration ? 'sha256:' + sha256(businessUrl) : 'sha256:' + 'a'.repeat(64)
const identity = { contractVersion: 1 as const, subject: 'owner', serviceBindingId }, owner = { adapterId: 'chrys', instanceId: '/provided-native', environment: 'local' as const }
if (configuration) {
  const dataDir=join(folder,'owner-state');await mkdir(dataDir,{recursive:true})
  const seed=await configuration.workflow({action:'project.template.read',projectId,templateId:'default'}) as any
  const definition=JSON.parse(seed.source);definition.title='排查事项'
  await configuration.workflow({action:'project.template.publish',projectId,source:JSON.stringify(definition),expectedRevision:seed.revision})
  expected={typeId:'default',typeName:'排查事项',originalAdoption:await configuration.effective({contractVersion:1,action:'task.configuration.effective',projectId})}

  const skillSha = sha256(await readFile(new URL('../../../../.agents/skills/teams-configuration/SKILL.md', import.meta.url), 'utf8'))
  const authority = { subject: identity.subject, serviceBinding: businessUrl, deviceId: 'provided-device' }
  const packages = new ContextPackages(dataDir, {
    authorize: async id => { const result = await ownerAssistant!.sessions.handle({ action: 'context.authorize', businessContextId: id, requestId }, ownerCall!) as { subject: string; serviceBinding: string }; return { ...result, deviceId: authority.deviceId } },
    directory: async plan => { const value = await ownerAssistant!.sessions.handle({ action: 'context.directory.resolve', businessContextId: plan.businessContextId, bindingId: plan.directory.bindingId, expectedRevision: plan.directory.expectedRevision, expectedIdentity: identity }, ownerCall!) as { root: string }; return value.root },
    capabilities: async () => { throw new Error('This provided-context fixture never loads or claims native ContextPackage adoption') },
    content: async () => { throw new Error('No external material in this fixture') }, load: async () => { throw new Error('Native load is outside this provided-context benchmark') }, get: async () => { throw new Error('No invented native receipt is available') },
  })
  ownerCall = async (component, raw) => {
    const input = raw as any
    if (component === 'account-access' && input.action === 'request-identity') return identity
    if (component === 'account-access' && input.action === 'invoke-bound') { if (canonical(input.expectedIdentity) !== canonical(identity) || input.componentId !== 'team-collaboration-server') throw new Error('Original configuration authority differs'); return configurationBackend(input.input, 'authorization') }
    if (component === 'agent-management' && input.action === 'work.instances') return { contractVersion: 1, instances: [{ selected: true, owner, capability: { status: 'supported' } }] }
    if (component === 'agent-management' && input.action === 'work.defaults') return { contractVersion: 1, owner, configuration: { role: 'provided-context-fixture', model: 'provided-context-fixture' } }
    if (component === 'agent-management' && input.action === 'context.prepare') { plans.set(input.requestId, input.plan); return packages.call('team-collaboration', input as ContextPackageCommand, authority) }
    throw new Error('Unexpected configuration preparation dependency')
  }
  ownerAssistant = taskConfigurationAssistant({ dataDir, businessUrl, device: { nodeId: authority.deviceId, pending: false }, resources: { skills: async () => [{ artifact: { name: 'teams-configuration', componentId: 'skill-teams-configuration', version: '0.0.0-fixture', files: [{ path: 'SKILL.md', sha256: skillSha }] } }] } } as unknown as ClientPluginConfig)
  const prepared = await ownerAssistant.sessions.handle({ action: 'assistant.session.prepare', target, requestId }, ownerCall) as { preparation: string; start: string }
  originalPreparation = prepared; ownerPlan = plans.get(requestId)
  if (prepared.preparation !== 'prepared' || prepared.start !== 'not-started' || !ownerPlan) throw new Error('The actual Owner did not prepare its original configuration request')
  workspace = (await ownerAssistant.sessions.handle({ action: 'context.directory.resolve', businessContextId: ownerPlan.businessContextId, bindingId: ownerPlan.directory.bindingId, expectedRevision: 1, expectedIdentity: identity }, ownerCall) as { root: string }).root
}
await mkdir(workspace, { recursive: true })
const context: BusinessInvocationContext = checkedBusinessInvocationContext({ contractVersion: 1, componentId: 'team-collaboration', scope: configuration ? { kind: 'configuration', configurationId: ownerPlan!.businessContextId } : { projectId, ...(mode !== 'project' ? { taskId, ...(nodeId ? { nodeId } : {}) } : {}) }, authority: { subject: identity.subject, serviceBindingId }, source: { sessionId: 'provided-source', cwd: workspace, owner }, locator: { componentId: 'team-collaboration', requestId } })
const all = configuration ? [...taskConfigurationCli.map(item => ({ ...item, componentId: 'team-collaboration', componentVersion: 'fixture' })), ...collaborationCommands.filter(item => ['shared-templates', 'shared-template-read'].includes(item.id)).map(item => ({ ...item, componentId: 'collaboration-workflow', componentVersion: 'fixture' }))] : [...taskKernelCliContributions, taskConfigurationCli[0]].map(item => ({ ...item, componentId: 'team-collaboration', componentVersion: 'fixture' }))
const policy: BusinessCliCapability = configuration ? ownerPlan!.manifest.cliCapability! : taskAssistantSessionScope(isConfigurationInvocation(context) ? {} : context.scope, mode === 'trial')
policy.commands = policy.commands.filter(grant => all.some(command => command.componentId === grant.componentId && command.id === grant.commandId))
const invocationStorage = new AsyncLocalStorage<BusinessInvocationContext>(), metadata = scopedPluginCliInventory(all, resolvedBusinessCliScope(policy, 'provided-fixture', context, all))
for (const contribution of metadata.filter(item => access === 'writes' || item.effect === 'read')) registry.register({
  definition: { ...contribution.definition, path: ['business', ...contribution.definition.path] }, documentation: contribution.documentation,
  async execute(originalValues) {
    const invocation = invocationStorage.getStore(); if (!invocation) throw new Error('Explicit native fixture invocation is required')
    const values = scopedPluginCliValues(resolvedBusinessCliScope(policy, 'provided-fixture', invocation, all), contribution.componentId, contribution.id, originalValues)
    const before = task?.calls.length ?? 0, peerBefore = task?.peerCalls.length ?? 0
    let result: any
    if (task && contribution.action.startsWith('unified-task.')) result = await task.cli({ action: contribution.action as 'unified-task.cli.read' | 'unified-task.cli.write', values })
    else {
      const forward = async (command: any) => {
        if (configuration) {
          const current = await ownerAssistant!.sessions.handle({ action: 'assistant.session.options', target }, ownerCall!) as { canLaunch: boolean }
          if (contribution.effect === 'write' && !current.canLaunch) throw Object.assign(new Error('Current Owner permission denies writing'), { status: 403 })
          if (command.action === 'task.configuration.effective' && (target.scene !== 'project-task-configuration' || command.projectId !== target.projectId) || command.action.startsWith('task.configuration.application.') && (target.scene !== 'project-task-configuration' || canonical(command.scope) !== canonical({ projectId, teamId })) || command.action.startsWith('task.configuration.type.') && canonical(command.scope) !== '{}') throw Object.assign(new Error('Command exceeds the original configuration target'), { status: 403 })
          return configurationBackend(command)
        }
        await appendFile(backendLog, JSON.stringify({ at: new Date().toISOString(), kind: 'business', action: command.action }) + '\n'); return task!.invoke(command)
      }
      result = contribution.action.startsWith('task-configuration.') ? await executeConfigurationCli({ action: contribution.action as 'task-configuration.cli.read' | 'task-configuration.cli.write', values }, forward) : await executeWorkflowCli(contribution.action, values, { source: async () => { throw new Error('Definition changes use the dedicated authoring fixture') }, json: async () => { throw new Error('No baseline file read was requested') }, call: forward })
    }
    if (task && contribution.action.startsWith('unified-task.')) for (const command of task.calls.slice(before)) await appendFile(backendLog, JSON.stringify({ at: new Date().toISOString(), kind: 'business', action: (command as { action: string }).action }) + '\n')
    if (task) for (const action of task.peerCalls.slice(peerBefore)) await appendFile(backendLog, JSON.stringify({ at: new Date().toISOString(), kind: 'peer', action }) + '\n')
    return { exitCode: result.status === 'ok' ? 0 : result.status === 'unknown' ? 3 : 1, value: result }
  },
})
const inspectionToken = randomUUID()
const inspect = async () => configuration ? { effective: await configuration.effective({ contractVersion: 1, action: 'task.configuration.effective', projectId }) } : mode === 'project' ? task!.invoke({ contractVersion: 1, action: 'task.list', scope: { projectId }, input: { limit: 20 } }) : { summary: await task!.invoke({ contractVersion: 1, action: 'task.summary.get', scope: { projectId, taskId } }), progress: (await task!.database.query<{ node_id: string | null; text: string }>("SELECT node_id,body->>'text' AS text FROM task_kernel_content WHERE task_id=$1 AND kind='progress' ORDER BY change_sequence", [taskId])).rows }
const server = createServer(async (request, response) => {
  try {
    if (request.method === 'POST' && request.url === '/inspect' && request.headers.authorization === 'Bearer ' + inspectionToken) { response.setHeader('Content-Type', 'application/json'); response.end(JSON.stringify(await inspect())); return }
    if (request.method !== 'POST' || request.url !== '/cli') { response.writeHead(404); response.end(); return }
    let body = ''; for await (const bytes of request) { body += bytes; if (body.length > 100000) throw new Error('Request exceeds fixture limit') }
    const input = JSON.parse(body), argv: unknown = input.argv, invocation = checkedBusinessInvocationContext(input.context)
    if (!Array.isArray(argv) || !argv.every(value => typeof value === 'string') || invocation.componentId !== context.componentId || canonical(invocation.scope) !== canonical(context.scope) || canonical(invocation.authority) !== canonical(context.authority) || canonical(invocation.locator) !== canonical(context.locator) || invocation.source.cwd !== workspace) throw new Error('Exact argv and the original Owner scope/request/workspace are required')
    const result = await invocationStorage.run(invocation, () => registry.run(argv, 'teams')); response.setHeader('Content-Type', 'application/json'); response.end(JSON.stringify(result))
  } catch (error) { response.writeHead(400); response.end(JSON.stringify({ exitCode: 1, value: { status: 'rejected', error: { code: 'invalid-input', message: error instanceof Error ? error.message : String(error) } } })) }
})
await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
const port = (server.address() as { port: number }).port, cli = join(folder, 'teams-cli'), proxy = join(folder, 'proxy.mjs'), quote = (value: string) => "'" + value.replaceAll("'", "'\\''") + "'"
await writeFile(proxy, `const response=await fetch('http://127.0.0.1:${port}/cli',{method:'POST',body:JSON.stringify({argv:process.argv.slice(2),context:process.env.ICODE_TEAMS_INVOCATION_CONTEXT})});const result=await response.json();console.log(JSON.stringify(result.value));process.exitCode=result.exitCode;`, { mode: 0o600 })
await writeFile(cli, '#!/bin/sh\nexec ' + quote(process.execPath) + ' ' + quote(proxy) + ' "$@"\n', { mode: 0o700 })
const providedContext = configuration ? ownerPlan!.manifest.inlineContext.value : { scene: mode, scope: context.scope, teamId, guidance: policy.guidance, opening: mode === 'project' ? '本次在当前项目管理任务；按明确要求查找或创建任务。' : '本次处理当前绑定的任务或显式选中节点；查询当前状态，按明确要求记录进展。', read: { componentId: 'team-collaboration', commandId: 'unified-task-read', values: { kind: mode === 'project' ? 'task.list' : 'task.summary.get', input: mode === 'project' ? '{"input":{"limit":10}}' : '{}' } } }
await writeFile(join(folder, 'fixture.json'), JSON.stringify({ mode, access, cli, workspace, context, backendLog, providedContext, expected, originalPreparation, inspection: { url: `http://127.0.0.1:${port}/inspect`, token: inspectionToken }, skill: fileURLToPath(new URL(`../../../../.agents/skills/teams-${configuration ? 'configuration' : 'collaboration'}/SKILL.md`, import.meta.url)), note: configuration ? 'Real Owner-prepared configuration request and grants; actual production parsers/service persistence with controlled account/project/native-adoption authorization. Native receipt remains not-started: no invented loaded/started receipt. Model receives only Owner scene/target/goal/read references, never acceptance expectations. No installed UI or ContextPackage/native adoption proof.' : 'Actual production Task CLI/service/PostgreSQL with a supplied original scope and controlled account/project authorization. No WorkContext/ContextPackage or installed UI adoption proof. Model receives scene, scope, guidance and read references, never acceptance expectations.' }, null, 2), { mode: 0o600 })
console.log(JSON.stringify({ fixture: join(folder, 'fixture.json') }))
const stop = async () => { await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve())); await task?.close(); await configuration?.close() }
process.once('SIGTERM', () => { void stop().then(() => process.exit(0), error => { console.error(error); process.exit(1) }) })
process.once('SIGINT', () => { void stop().then(() => process.exit(0), error => { console.error(error); process.exit(1) }) })
